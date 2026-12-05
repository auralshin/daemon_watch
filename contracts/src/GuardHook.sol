// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {SqrtPriceMath} from "v4-core/libraries/SqrtPriceMath.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {SafeCast} from "v4-core/libraries/SafeCast.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/types/BeforeSwapDelta.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {MandateRegistry} from "./MandateRegistry.sol";

/// @notice Uniswap v4 hook that enforces an agent's on-chain mandate on every swap and liquidity change.
/// @dev The PoolManager caller is the router, so agent identity (and the swap recipient) travel in hookData.
contract GuardHook {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    IPoolManager public immutable poolManager;
    MandateRegistry public immutable registry;

    error NotPoolManager();
    error RouterNotAllowed(address router);
    error ExactInputOnly();
    error GlobalPause();
    error AgentNotActive(address agent);
    error AgentPaused(address agent);
    error PairNotAllowed(address tokenIn, address tokenOut);
    error PoolNotAllowed(bytes32 poolId);
    error RecipientNotAgent(address recipient, address agent);
    error TradeTooLarge(uint256 usdValue, uint256 maxUsd);
    error PriceTooFarFromOracle(uint256 deviationBps, uint256 maxBps);
    error UnexpectedDelta();
    error PositionNotAgent(bytes32 salt, address agent);

    constructor(IPoolManager poolManager_, MandateRegistry registry_) {
        poolManager = poolManager_;
        registry = registry_;
        Hooks.validateHookPermissions(
            IHooks(address(this)),
            Hooks.Permissions({
                beforeInitialize: false,
                afterInitialize: false,
                beforeAddLiquidity: true,
                afterAddLiquidity: false,
                beforeRemoveLiquidity: true,
                afterRemoveLiquidity: false,
                beforeSwap: true,
                afterSwap: true,
                beforeDonate: false,
                afterDonate: false,
                beforeSwapReturnDelta: false,
                afterSwapReturnDelta: false,
                afterAddLiquidityReturnDelta: false,
                afterRemoveLiquidityReturnDelta: false
            })
        );
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (!registry.routers(sender)) revert RouterNotAllowed(sender);
        if (params.amountSpecified >= 0) revert ExactInputOnly();
        (address agent, address recipient) = abi.decode(hookData, (address, address));

        MandateRegistry.Mandate memory m = _activeMandate(agent);
        (address tokenIn, address tokenOut) = _tokens(key, params.zeroForOne);
        _checkPairAndPool(agent, key, tokenIn, tokenOut);
        if (recipient != agent) revert RecipientNotAgent(recipient, agent);

        uint256 usdIn = registry.usdValue(tokenIn, uint256(-params.amountSpecified));
        if (usdIn > m.maxTradeUsd) revert TradeTooLarge(usdIn, m.maxTradeUsd);

        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    function afterSwap(
        address,
        PoolKey calldata key,
        SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata hookData
    ) external onlyPoolManager returns (bytes4, int128) {
        (address agent,) = abi.decode(hookData, (address, address));
        MandateRegistry.Mandate memory m = registry.mandateOf(agent);

        (address tokenIn, address tokenOut) = _tokens(key, params.zeroForOne);
        (int128 dIn, int128 dOut) =
            params.zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
        if (dIn > 0 || dOut < 0) revert UnexpectedDelta();
        // Negate in int256: -type(int128).min does not fit in int128.
        uint256 usdIn = registry.usdValue(tokenIn, uint256(-int256(dIn)));
        uint256 usdOut = registry.usdValue(tokenOut, uint256(int256(dOut)));

        // Only an unfavourable fill leaks value, so only that side is bounded.
        if (usdOut < usdIn) {
            uint256 devBps = ((usdIn - usdOut) * 10_000 + usdIn - 1) / usdIn; // round up: a cap must not admit 50.x bps
            if (devBps > m.maxOracleDeviationBps) revert PriceTooFarFromOracle(devBps, m.maxOracleDeviationBps);
        }
        registry.recordSpend(agent, usdIn);
        return (IHooks.afterSwap.selector, 0);
    }

    /// @dev The registry owner seeds and manages liquidity outside any mandate.
    function beforeAddLiquidity(
        address sender,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata hookData
    ) external onlyPoolManager returns (bytes4) {
        address agent = _positionOwner(sender, params, hookData);
        if (agent != registry.owner()) {
            MandateRegistry.Mandate memory m = _activeMandate(agent);
            (address t0, address t1) = _tokens(key, true);
            _checkPairAndPool(agent, key, t0, t1);
            uint256 usd = _liquidityUsd(key, params, t0, t1);
            if (usd > m.maxTradeUsd) revert TradeTooLarge(usd, m.maxTradeUsd);
            registry.recordSpend(agent, usd);
        }
        return IHooks.beforeAddLiquidity.selector;
    }

    /// @dev Removing returns the agent's own funds, so it stays open while paused, inactive or de-listed (like repay).
    function beforeRemoveLiquidity(
        address sender,
        PoolKey calldata,
        ModifyLiquidityParams calldata params,
        bytes calldata hookData
    ) external view onlyPoolManager returns (bytes4) {
        _positionOwner(sender, params, hookData);
        return IHooks.beforeRemoveLiquidity.selector;
    }

    function _activeMandate(address agent) private view returns (MandateRegistry.Mandate memory m) {
        if (registry.globalPaused()) revert GlobalPause();
        m = registry.mandateOf(agent);
        if (!m.active) revert AgentNotActive(agent);
        if (m.paused) revert AgentPaused(agent);
    }

    function _checkPairAndPool(address agent, PoolKey calldata key, address tokenIn, address tokenOut) private view {
        if (!registry.isPairAllowed(agent, tokenIn, tokenOut)) revert PairNotAllowed(tokenIn, tokenOut);
        // Anyone can initialise a pool with this hook, so the fee and tick spacing must be pinned too.
        bytes32 poolId = PoolId.unwrap(key.toId());
        if (!registry.pools(poolId)) revert PoolNotAllowed(poolId);
    }

    /// @return agent from hookData, which must own the position (salt) the allow-listed router is changing
    function _positionOwner(address sender, ModifyLiquidityParams calldata params, bytes calldata hookData)
        private
        view
        returns (address agent)
    {
        if (!registry.liquidityRouters(sender)) revert RouterNotAllowed(sender);
        agent = abi.decode(hookData, (address));
        if (params.salt != bytes32(uint256(uint160(agent)))) revert PositionNotAgent(params.salt, agent);
    }

    /// @dev USD value of the tokens the pool will take for this liquidity at the current price, as the pool rounds.
    function _liquidityUsd(PoolKey calldata key, ModifyLiquidityParams calldata params, address t0, address t1)
        private
        view
        returns (uint256)
    {
        (uint160 price,,,) = poolManager.getSlot0(key.toId());
        uint160 lower = TickMath.getSqrtPriceAtTick(params.tickLower);
        uint160 upper = TickMath.getSqrtPriceAtTick(params.tickUpper);
        uint160 mid = price < lower ? lower : price > upper ? upper : price;
        uint128 liquidity = SafeCast.toUint128(uint256(params.liquidityDelta));
        return registry.usdValue(t0, SqrtPriceMath.getAmount0Delta(mid, upper, liquidity, true))
            + registry.usdValue(t1, SqrtPriceMath.getAmount1Delta(lower, mid, liquidity, true));
    }

    function _tokens(PoolKey calldata key, bool zeroForOne) private pure returns (address, address) {
        address t0 = Currency.unwrap(key.currency0);
        address t1 = Currency.unwrap(key.currency1);
        return zeroForOne ? (t0, t1) : (t1, t0);
    }
}
