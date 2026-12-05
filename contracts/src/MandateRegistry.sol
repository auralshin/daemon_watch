// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IPriceFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

/// @notice On-chain source of truth for agent mandates. ENS mirrors it; the guard hook enforces it.
/// @dev Timelock rule. With `delay` > 0, a change that widens what an agent may do takes effect only through
/// queue(call) and, `delay` seconds later, execute(call); calling the setter directly reverts NeedsTimelock.
/// Widening: activating an agent, unpausing (agent or global), raising maxTradeUsd, maxOracleDeviationBps,
/// maxSlippageBps or maxDailyUsd, allowing a pair, pool, router or liquidity router, setting a non-zero feed,
/// raising maxOracleAge, lowering the delay. Everything else is instant: pausing, any tightening, setHook,
/// ownership transfer, and the mandate hash and policy version (commitments the harness checks, failing closed on a
/// mismatch; the signed path below changes only these; the version never goes down). A queued change waits the delay
/// in force at execution. Every pause (setPaused or setGlobalPaused true, or setMandate with paused) bumps queueEpoch,
/// which voids every queued call: queue ids are keccak256(abi.encode(queueEpoch, data)).
contract MandateRegistry {
    struct Mandate {
        bool active;
        bool paused;
        uint64 policyVersion;
        uint256 maxTradeUsd; // 8 decimals
        uint16 maxOracleDeviationBps;
        uint16 maxSlippageBps; // off-chain only (minAmountOut vs the quote); the hook bounds fills by maxOracleDeviationBps
        bytes32 mandateHash;
        uint256 maxDailyUsd; // 8 decimals; swap input plus LP adds per epoch (UTC day); 0 blocks both
    }

    uint256 public constant EPOCH = 1 days;
    /// @dev EIP-712, identical to harness/src/core/mandate.ts mandateTypedData. verifyingContract (this registry) stops a
    /// signature made for one registry applying on another with the same owner; expires is unix seconds.
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant MANDATE_TYPEHASH =
        keccak256("Mandate(bytes32 mandateHash,address account,uint64 version,uint64 expires)");

    address public owner;
    address public pendingOwner;
    bool public globalPaused;
    uint256 public maxOracleAge;
    /// @notice The only address that may record spend: the GuardHook.
    address public hook;
    uint256 public delay;
    bool private _timelocked;
    uint256 public queueEpoch;

    mapping(address agent => Mandate) internal _mandates;
    mapping(address agent => mapping(uint256 epoch => uint256 usd)) public spent;
    mapping(address agent => mapping(bytes32 pairId => bool)) public pairAllowed;
    mapping(bytes32 poolId => bool) public pools;
    mapping(address router => bool) public routers;
    mapping(address router => bool) public liquidityRouters;
    mapping(address token => IPriceFeed) public feeds;
    mapping(bytes32 id => uint256 timestamp) public queuedAt;

    event MandateSet(address indexed agent, uint64 policyVersion, bytes32 mandateHash);
    event PairSet(address indexed agent, address tokenA, address tokenB, bool allowed);
    event AgentPaused(address indexed agent, bool paused);
    event GlobalPaused(bool paused);
    event PoolSet(bytes32 indexed poolId, bool allowed);
    event RouterSet(address indexed router, bool allowed);
    event LiquidityRouterSet(address indexed router, bool allowed);
    event FeedSet(address indexed token, address feed);
    event MaxOracleAgeSet(uint256 age);
    event HookSet(address hook);
    event DelaySet(uint256 delay);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Queued(bytes32 indexed id, bytes data, uint256 readyAt);
    event Cancelled(bytes32 indexed id);
    event Executed(bytes32 indexed id);
    event Spent(address indexed agent, uint256 indexed epoch, uint256 usd, uint256 total);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error NoFeed(address token);
    error StaleOracle(address token, uint256 updatedAt);
    error OracleFromFuture(address token, uint256 updatedAt);
    error BadOraclePrice(address token);
    error NotHook();
    error DailyCapExceeded(address agent, uint256 spent, uint256 cap);
    error NeedsTimelock();
    error NotQueued(bytes32 id);
    error TooEarly(bytes32 id, uint256 readyAt);
    error SignatureExpired(uint64 expires);
    error StaleVersion(uint64 version, uint64 current);
    error BadSignature();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(uint256 maxOracleAge_) {
        owner = msg.sender;
        maxOracleAge = maxOracleAge_;
        emit OwnershipTransferred(address(0), msg.sender);
        emit MaxOracleAgeSet(maxOracleAge_);
    }

    // ---------- ownership (two-step) ----------

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---------- timelock ----------

    function queue(bytes calldata data) external onlyOwner returns (bytes32 id) {
        id = keccak256(abi.encode(queueEpoch, data));
        queuedAt[id] = block.timestamp;
        emit Queued(id, data, block.timestamp + delay);
    }

    function cancel(bytes32 id) external onlyOwner {
        if (queuedAt[id] == 0) revert NotQueued(id);
        delete queuedAt[id];
        emit Cancelled(id);
    }

    /// @notice Runs a queued call on this contract as the owner, once the delay has passed.
    function execute(bytes calldata data) external onlyOwner returns (bytes memory ret) {
        bytes32 id = keccak256(abi.encode(queueEpoch, data));
        uint256 t = queuedAt[id];
        if (t == 0) revert NotQueued(id);
        if (block.timestamp < t + delay) revert TooEarly(id, t + delay);
        delete queuedAt[id];
        _timelocked = true;
        bool ok;
        (ok, ret) = address(this).delegatecall(data);
        _timelocked = false;
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        emit Executed(id);
    }

    function setDelay(uint256 delay_) external onlyOwner {
        if (delay_ < delay) _widen();
        delay = delay_;
        emit DelaySet(delay_);
    }

    // ---------- mandates ----------

    function setMandate(address agent, Mandate calldata m) external onlyOwner {
        Mandate storage o = _mandates[agent];
        if (m.policyVersion < o.policyVersion) revert StaleVersion(m.policyVersion, o.policyVersion);
        if (m.paused) queueEpoch++;
        if (
            (m.active && !o.active) || (!m.paused && o.paused) || m.maxTradeUsd > o.maxTradeUsd
                || m.maxOracleDeviationBps > o.maxOracleDeviationBps || m.maxSlippageBps > o.maxSlippageBps
                || m.maxDailyUsd > o.maxDailyUsd
        ) _widen();
        _mandates[agent] = m;
        emit MandateSet(agent, m.policyVersion, m.mandateHash);
        emit AgentPaused(agent, m.paused);
    }

    /// @notice Applies an owner-signed mandate commitment (hash and version only); anyone may submit it.
    function setMandateSigned(address account, bytes32 mandateHash, uint64 version, uint64 expires, bytes calldata signature)
        external
    {
        if (block.timestamp >= expires) revert SignatureExpired(expires);
        Mandate storage m = _mandates[account];
        if (version <= m.policyVersion) revert StaleVersion(version, m.policyVersion);
        if (_signer(mandateDigest(account, mandateHash, version, expires), signature) != owner) revert BadSignature();
        (m.policyVersion, m.mandateHash) = (version, mandateHash);
        emit MandateSet(account, version, mandateHash);
    }

    function setPair(address agent, address tokenA, address tokenB, bool allowed) external onlyOwner {
        bytes32 id = pairId(tokenA, tokenB);
        if (allowed && !pairAllowed[agent][id]) _widen();
        pairAllowed[agent][id] = allowed;
        emit PairSet(agent, tokenA, tokenB, allowed);
    }

    function setPaused(address agent, bool paused) external onlyOwner {
        if (!paused && _mandates[agent].paused) _widen();
        if (paused) queueEpoch++;
        _mandates[agent].paused = paused;
        emit AgentPaused(agent, paused);
    }

    function setGlobalPaused(bool paused) external onlyOwner {
        if (!paused && globalPaused) _widen();
        if (paused) queueEpoch++;
        globalPaused = paused;
        emit GlobalPaused(paused);
    }

    function setPool(bytes32 poolId, bool allowed) external onlyOwner {
        if (allowed && !pools[poolId]) _widen();
        pools[poolId] = allowed;
        emit PoolSet(poolId, allowed);
    }

    function setRouter(address router, bool allowed) external onlyOwner {
        if (allowed && !routers[router]) _widen();
        routers[router] = allowed;
        emit RouterSet(router, allowed);
    }

    function setLiquidityRouter(address router, bool allowed) external onlyOwner {
        if (allowed && !liquidityRouters[router]) _widen();
        liquidityRouters[router] = allowed;
        emit LiquidityRouterSet(router, allowed);
    }

    function setFeed(address token, IPriceFeed feed) external onlyOwner {
        if (address(feed) != address(0)) _widen();
        feeds[token] = feed;
        emit FeedSet(token, address(feed));
    }

    function setMaxOracleAge(uint256 age) external onlyOwner {
        if (age > maxOracleAge) _widen();
        maxOracleAge = age;
        emit MaxOracleAgeSet(age);
    }

    function setHook(address hook_) external onlyOwner {
        hook = hook_;
        emit HookSet(hook_);
    }

    // ---------- spend cap ----------

    /// @notice Adds `usd` (8 decimals) to the agent's spend this epoch; reverts past maxDailyUsd.
    function recordSpend(address agent, uint256 usd) external {
        if (msg.sender != hook) revert NotHook();
        uint256 epoch = block.timestamp / EPOCH;
        uint256 total = spent[agent][epoch] + usd;
        uint256 cap = _mandates[agent].maxDailyUsd;
        if (total > cap) revert DailyCapExceeded(agent, total, cap);
        spent[agent][epoch] = total;
        emit Spent(agent, epoch, usd, total);
    }

    function spentToday(address agent) external view returns (uint256) {
        return spent[agent][block.timestamp / EPOCH];
    }

    // ---------- views ----------

    function mandateOf(address agent) external view returns (Mandate memory) {
        return _mandates[agent];
    }

    function isPairAllowed(address agent, address tokenA, address tokenB) external view returns (bool) {
        return pairAllowed[agent][pairId(tokenA, tokenB)];
    }

    function pairId(address tokenA, address tokenB) public pure returns (bytes32) {
        (address a, address b) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        return keccak256(abi.encode(a, b));
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return
            keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Mandate"), keccak256("1"), block.chainid, address(this)));
    }

    /// @notice The EIP-712 digest the owner signs for setMandateSigned, on this chain and this registry.
    function mandateDigest(address account, bytes32 mandateHash, uint64 version, uint64 expires)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(MANDATE_TYPEHASH, mandateHash, account, version, expires));
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    /// @notice USD value (8 decimals) of `amount` raw units of `token`. Reverts on missing or stale price (fail closed).
    function usdValue(address token, uint256 amount) public view returns (uint256) {
        IPriceFeed feed = feeds[token];
        if (address(feed) == address(0)) revert NoFeed(token);
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert BadOraclePrice(token);
        if (updatedAt > block.timestamp) revert OracleFromFuture(token, updatedAt);
        if (block.timestamp - updatedAt > maxOracleAge) revert StaleOracle(token, updatedAt);
        uint256 d = uint256(IERC20Decimals(token).decimals()) + feed.decimals();
        return d >= 8 ? amount * uint256(answer) / 10 ** (d - 8) : amount * uint256(answer) * 10 ** (8 - d);
    }

    function _widen() private view {
        if (delay != 0 && !_timelocked) revert NeedsTimelock();
    }

    function _signer(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 s = bytes32(sig[32:64]);
        // EIP-2: the high-s twin of a signature is also valid, so only low s is accepted.
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(digest, uint8(sig[64]), bytes32(sig[:32]), s);
    }
}
