// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Called after a session call; reverts to undo it. `paused` is the account's kill switch.
interface IPostCheck {
    function check(address account, address target, bool paused) external view;
}

/// @notice The session-key rule engine, keyed by (target, selector). Shared by AgentAccount and AgentPolicyModule.
/// @dev Argument indices count 32-byte calldata words after the selector, from 0. Only static head words.
abstract contract SessionRules {
    struct Rule {
        bool allowed;
        /// Blocked while paused; risk-reducing rules (repay, supply, approve) stay open.
        bool riskIncreasing;
        bool hasSet;
        /// Word that must be in the (target, selector) allowed-values set when hasSet.
        uint8 setArg;
        /// Bit i set: word i must equal the account address.
        uint32 pinSelfMask;
        /// Bit i set: word i must equal the (target, selector, i) exact value.
        uint32 exactMask;
        address postCheck;
    }

    error NotAllowed();
    error NotSelf(uint256 arg);
    error NotInSet(uint256 arg, bytes32 value);
    error NotExact(uint256 arg, bytes32 value);
    error AccountPaused();

    function _authorize(
        Rule memory r,
        bool paused,
        address account,
        bytes calldata data,
        mapping(bytes32 => bool) storage set,
        mapping(uint256 => bytes32) storage exact
    ) internal view {
        if (!r.allowed) revert NotAllowed();
        if (paused && r.riskIncreasing) revert AccountPaused();
        bytes32 self = bytes32(uint256(uint160(account)));
        uint256 mask = r.pinSelfMask;
        for (uint256 i; mask != 0; ++i) {
            if (mask & 1 != 0 && _arg(data, i) != self) revert NotSelf(i);
            mask >>= 1;
        }
        mask = r.exactMask;
        for (uint256 i; mask != 0; ++i) {
            if (mask & 1 != 0) {
                bytes32 v = _arg(data, i);
                if (v != exact[i]) revert NotExact(i, v);
            }
            mask >>= 1;
        }
        if (r.hasSet) {
            bytes32 v = _arg(data, r.setArg);
            if (!set[v]) revert NotInSet(r.setArg, v);
        }
    }

    function _arg(bytes calldata data, uint256 i) private pure returns (bytes32) {
        uint256 end = 36 + 32 * i;
        if (data.length < end) revert NotAllowed();
        return bytes32(data[end - 32:end]);
    }
}

/// @notice Minimal smart account: the human owner can do anything; the agent's session key may only make calls
/// that match an owner-set rule. Reference account; AgentPolicyModule runs the same rules on any ERC-7579 account.
contract AgentAccount is SessionRules {
    address public immutable owner;
    address public sessionKey;
    bool public paused;

    mapping(address target => mapping(bytes4 selector => Rule)) public rules;
    mapping(address target => mapping(bytes4 selector => mapping(bytes32 value => bool))) public allowedValue;
    mapping(address target => mapping(bytes4 selector => mapping(uint256 arg => bytes32))) public exactValue;

    event SessionKeySet(address sessionKey);
    event RuleSet(address indexed target, bytes4 indexed selector, Rule rule);
    event AllowedValueSet(address indexed target, bytes4 indexed selector, bytes32 value, bool allowed);
    event ExactValueSet(address indexed target, bytes4 indexed selector, uint256 arg, bytes32 value);
    event PausedSet(bool paused);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotAllowed();
        _;
    }

    constructor(address owner_, address sessionKey_) {
        owner = owner_;
        sessionKey = sessionKey_;
        emit SessionKeySet(sessionKey_);
    }

    function setSessionKey(address sessionKey_) external onlyOwner {
        sessionKey = sessionKey_;
        emit SessionKeySet(sessionKey_);
    }

    function setRule(address target, bytes4 selector, Rule calldata rule) external onlyOwner {
        rules[target][selector] = rule;
        emit RuleSet(target, selector, rule);
    }

    function setAllowedValue(address target, bytes4 selector, bytes32 value, bool allowed) external onlyOwner {
        allowedValue[target][selector][value] = allowed;
        emit AllowedValueSet(target, selector, value, allowed);
    }

    function setExactValue(address target, bytes4 selector, uint256 arg, bytes32 value) external onlyOwner {
        exactValue[target][selector][arg] = value;
        emit ExactValueSet(target, selector, arg, value);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function execute(address target, uint256 value, bytes calldata data) external returns (bytes memory ret) {
        address postCheck;
        if (msg.sender != owner) {
            if (msg.sender != sessionKey || sessionKey == address(0) || value != 0 || data.length < 4) {
                revert NotAllowed();
            }
            bytes4 selector = bytes4(data[:4]);
            Rule memory r = rules[target][selector];
            _authorize(r, paused, address(this), data, allowedValue[target][selector], exactValue[target][selector]);
            postCheck = r.postCheck;
        }
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        if (postCheck != address(0)) IPostCheck(postCheck).check(address(this), target, paused);
    }
}
