// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {CustomRevert} from "v4-core/libraries/CustomRevert.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta, toBalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";

import {DemoBase} from "../script/DemoBase.sol";
import {GuardHook} from "../src/GuardHook.sol";
import {GuardedRouter} from "../src/GuardedRouter.sol";
import {GuardedLiquidityRouter} from "../src/GuardedLiquidityRouter.sol";
import {AgentAccount, SessionRules} from "../src/AgentAccount.sol";
import {MandateRegistry} from "../src/MandateRegistry.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

contract GuardHookTest is Test, DemoBase {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    Demo d;
    address session = makeAddr("session");
    address attacker = makeAddr("attacker");

    function setUp() public {
        PoolManager manager = new PoolManager(address(this));
        d = _deployDemo(manager, address(this), address(this), session, keccak256("mandate"), 1, 1 hours);
    }

    // ---------- helpers ----------

    function _swap(PoolKey memory key, IERC20 tokenIn, uint128 amountIn, uint128 minOut, address recipient)
        internal
        returns (bytes memory)
    {
        vm.prank(session);
        return d.account.execute(address(d.router), 0, _swapCall(key, tokenIn, amountIn, minOut, recipient));
    }

    function _swapCall(PoolKey memory key, IERC20 tokenIn, uint128 amountIn, uint128 minOut, address recipient)
        internal
        view
        returns (bytes memory)
    {
        bool zeroForOne = Currency.unwrap(key.currency0) == address(tokenIn);
        return abi.encodeCall(GuardedRouter.swap, (key, zeroForOne, amountIn, minOut, recipient, block.timestamp + 60));
    }

    function _hookErr(bytes4 hookFn, bytes memory reason) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            address(d.hook),
            hookFn,
            reason,
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    function _before(bytes memory reason) internal view returns (bytes memory) {
        return _hookErr(IHooks.beforeSwap.selector, reason);
    }

    // ---------- happy path ----------

    function test_swapUsdcForWeth() public {
        address acct = address(d.account);
        uint256 usdc0 = d.usdc.balanceOf(acct);
        uint256 weth0 = d.weth.balanceOf(acct);
        uint256 out = abi.decode(_swap(d.ethPool, d.usdc, 3000e6, 0, acct), (uint256));
        assertEq(d.usdc.balanceOf(acct), usdc0 - 3000e6);
        assertEq(d.weth.balanceOf(acct), weth0 + out);
        assertApproxEqRel(out, 1e18, 0.002e18); // within 20 bps of the oracle
    }

    function test_swapWethForUsdc() public {
        address acct = address(d.account);
        uint256 out = abi.decode(_swap(d.ethPool, d.weth, 1e18, 0, acct), (uint256));
        assertApproxEqRel(out, 3000e6, 0.002e18);
    }

    // ---------- hook rules ----------

    function test_revert_recipientNotAgent() public {
        // The session key is stopped at the account first, so send as the owner to reach the hook.
        vm.expectRevert(
            _before(abi.encodeWithSelector(GuardHook.RecipientNotAgent.selector, attacker, address(d.account)))
        );
        d.account.execute(address(d.router), 0, _swapCall(d.ethPool, d.usdc, 1000e6, 0, attacker));
    }

    function test_revert_sessionRecipientNotSelf() public {
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotSelf.selector, 8));
        _swap(d.ethPool, d.usdc, 1000e6, 0, attacker);
    }

    function test_revert_tradeTooLarge() public {
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.TradeTooLarge.selector, 6000e8, 5000e8)));
        _swap(d.ethPool, d.usdc, 6000e6, 0, address(d.account));
    }

    function test_revert_pairNotAllowed() public {
        vm.expectRevert(
            _before(abi.encodeWithSelector(GuardHook.PairNotAllowed.selector, address(d.usdc), address(d.wbtc)))
        );
        _swap(d.btcPool, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_agentPaused() public {
        d.registry.setPaused(address(d.account), true);
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.AgentPaused.selector, address(d.account))));
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_globalPause() public {
        d.registry.setGlobalPaused(true);
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.GlobalPause.selector)));
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_agentNotActive() public {
        MandateRegistry.Mandate memory m = d.registry.mandateOf(address(d.account));
        m.active = false;
        d.registry.setMandate(address(d.account), m);
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.AgentNotActive.selector, address(d.account))));
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_priceTooFarFromOracle() public {
        // Oracle says ETH is 3,100 but the pool still pays about 3,000: selling WETH leaks about 3.3%.
        d.wethFeed.setPrice(3100e8);
        vm.prank(session);
        (bool ok, bytes memory err) = address(d.account).call(
            abi.encodeCall(
                AgentAccount.execute,
                (
                    address(d.router),
                    0,
                    abi.encodeCall(
                        GuardedRouter.swap,
                        (d.ethPool, Currency.unwrap(d.ethPool.currency0) == address(d.weth), 1e18, 0, address(d.account), block.timestamp + 60)
                    )
                )
            )
        );
        assertFalse(ok);
        (, bytes4 fn, bytes memory reason,) = abi.decode(_stripSelector(err), (address, bytes4, bytes, bytes));
        assertEq(fn, IHooks.afterSwap.selector);
        assertEq(bytes4(reason), GuardHook.PriceTooFarFromOracle.selector);
    }

    function test_revert_fillJustOverDeviation() public {
        // 2984.85 USDC for 1 WETH at a 3,000 oracle is 50.5 bps worse; it must not round down to the 50 bps cap.
        vm.expectRevert(abi.encodeWithSelector(GuardHook.PriceTooFarFromOracle.selector, 51, 50));
        _afterSwap(d.weth, 1e18, 2984.85e6);
    }

    function test_fillAtDeviationCapPasses() public {
        _afterSwap(d.weth, 1e18, 2985e6);
    }

    function test_revert_int128MinInputIsNamedError() public {
        // Negating type(int128).min in int128 would panic; the hook must still reach its own checks.
        bool zeroForOne = Currency.unwrap(d.ethPool.currency0) == address(d.weth);
        BalanceDelta delta =
            zeroForOne ? toBalanceDelta(type(int128).min, int128(1e6)) : toBalanceDelta(int128(1e6), type(int128).min);
        vm.prank(address(d.manager));
        vm.expectPartialRevert(GuardHook.PriceTooFarFromOracle.selector);
        d.hook.afterSwap(
            address(d.router),
            d.ethPool,
            SwapParams(zeroForOne, -1, 0),
            delta,
            abi.encode(address(d.account), address(d.account))
        );
    }

    function test_favourableOracleMovePasses() public {
        // Buying WETH below the oracle price is not a leak.
        d.wethFeed.setPrice(3100e8);
        _swap(d.ethPool, d.usdc, 3000e6, 0, address(d.account));
    }

    function test_revert_staleOracle() public {
        vm.warp(block.timestamp + 2 hours);
        (, , , uint256 updatedAt,) = d.usdcFeed.latestRoundData();
        vm.expectRevert(
            _before(abi.encodeWithSelector(MandateRegistry.StaleOracle.selector, address(d.usdc), updatedAt))
        );
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_poolNotAllowlisted() public {
        // Anyone can initialise another pool on the allowed pair with our hook, e.g. with a fee paid to the attacker.
        PoolKey memory rogue = d.ethPool;
        rogue.fee = 4500;
        (IERC20 t0, IERC20 t1) = (IERC20(Currency.unwrap(rogue.currency0)), IERC20(Currency.unwrap(rogue.currency1)));
        uint160 sqrtP = _sqrtPriceX96(d, t0, t1);
        d.manager.initialize(rogue, sqrtP);
        int24 tick = TickMath.getTickAtSqrtPrice(sqrtP) / TICK_SPACING * TICK_SPACING;
        (int24 lower, int24 upper) = (tick - RANGE_TICKS, tick + RANGE_TICKS);
        (uint256 a0, uint256 a1) = t0 == d.usdc ? (uint256(1_000_000e6), uint256(334e18)) : (uint256(334e18), uint256(1_000_000e6));
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtP, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), a0, a1
        );
        d.liquidityRouter.addLiquidity(rogue, lower, upper, liquidity, type(uint128).max, type(uint128).max, block.timestamp);

        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.PoolNotAllowed.selector, PoolId.unwrap(rogue.toId()))));
        _swap(rogue, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_routerNotAllowlisted() public {
        PoolSwapTest other = new PoolSwapTest(d.manager);
        d.usdc.approve(address(other), type(uint256).max);
        bool zeroForOne = Currency.unwrap(d.ethPool.currency0) == address(d.usdc);
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.RouterNotAllowed.selector, address(other))));
        other.swap(
            d.ethPool,
            SwapParams(zeroForOne, -1000e6, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            abi.encode(address(d.account), address(d.account))
        );
    }

    function test_revert_routerRevokedInRegistry() public {
        d.registry.setRouter(address(d.router), false);
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.RouterNotAllowed.selector, address(d.router))));
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_exactOutput() public {
        PoolSwapTest other = new PoolSwapTest(d.manager);
        d.registry.setRouter(address(other), true);
        bool zeroForOne = Currency.unwrap(d.ethPool.currency0) == address(d.usdc);
        vm.expectRevert(_before(abi.encodeWithSelector(GuardHook.ExactInputOnly.selector)));
        other.swap(
            d.ethPool,
            SwapParams(zeroForOne, 1e17, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            abi.encode(address(d.account), address(d.account))
        );
    }

    // ---------- router rules ----------

    function test_revert_unhookedPool() public {
        PoolKey memory bare = d.ethPool;
        bare.hooks = IHooks(address(0));
        vm.expectRevert(abi.encodeWithSelector(GuardedRouter.WrongHook.selector, address(0)));
        _swap(bare, d.usdc, 1000e6, 0, address(d.account));
    }

    function test_revert_tooLittleReceived() public {
        vm.expectPartialRevert(GuardedRouter.TooLittleReceived.selector);
        _swap(d.ethPool, d.usdc, 3000e6, 2e18, address(d.account));
    }

    function test_revert_deadline() public {
        bool zeroForOne = Currency.unwrap(d.ethPool.currency0) == address(d.usdc);
        bytes memory call =
            abi.encodeCall(GuardedRouter.swap, (d.ethPool, zeroForOne, 1000e6, 0, address(d.account), block.timestamp - 1));
        vm.prank(session);
        vm.expectRevert(GuardedRouter.DeadlinePassed.selector);
        d.account.execute(address(d.router), 0, call);
    }

    // ---------- session key scope ----------

    function test_revert_sessionKeyCannotTransfer() public {
        vm.prank(session);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        d.account.execute(address(d.usdc), 0, abi.encodeCall(IERC20.transfer, (attacker, 1e6)));
    }

    function test_revert_sessionKeyCannotApprove() public {
        vm.prank(session);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        d.account.execute(address(d.usdc), 0, abi.encodeCall(IERC20.approve, (attacker, type(uint256).max)));
    }

    function test_revert_revokedSessionKey() public {
        d.account.setSessionKey(address(0));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
    }

    // ---------- daily spend cap ----------

    function _setDailyCap(uint256 cap) internal {
        MandateRegistry.Mandate memory m = d.registry.mandateOf(address(d.account));
        m.maxDailyUsd = cap;
        d.registry.setMandate(address(d.account), m);
    }

    function test_swapsRecordSpend() public {
        _swap(d.ethPool, d.usdc, 3000e6, 0, address(d.account));
        _swap(d.ethPool, d.usdc, 1000e6, 0, address(d.account));
        assertEq(d.registry.spentToday(address(d.account)), 4000e8);
    }

    function test_revert_swapPastDailyCap() public {
        _setDailyCap(5000e8);
        _swap(d.ethPool, d.usdc, 3000e6, 0, address(d.account));
        vm.expectRevert(
            _hookErr(
                IHooks.afterSwap.selector,
                abi.encodeWithSelector(MandateRegistry.DailyCapExceeded.selector, address(d.account), 5500e8, 5000e8)
            )
        );
        _swap(d.ethPool, d.usdc, 2500e6, 0, address(d.account));
    }

    function test_dailyCapResetsNextEpoch() public {
        _setDailyCap(5000e8);
        _swap(d.ethPool, d.usdc, 4000e6, 0, address(d.account));
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        d.usdcFeed.setPrice(1e8);
        d.wethFeed.setPrice(3000e8);
        _swap(d.ethPool, d.usdc, 4000e6, 0, address(d.account));
        assertEq(d.registry.spentToday(address(d.account)), 4000e8);
    }

    // ---------- liquidity ----------

    function _range(PoolKey memory key) internal view returns (int24 lower, int24 upper) {
        (, int24 tick,,) = d.manager.getSlot0(key.toId());
        tick = tick / TICK_SPACING * TICK_SPACING;
        return (tick - 100, tick + 100);
    }

    /// @dev Liquidity worth about `usdcAmount` of USDC plus the matching WETH in the ETH pool's +/-1% range.
    function _liquidity(uint256 usdcAmount) internal view returns (uint128) {
        (uint160 sqrtP,,,) = d.manager.getSlot0(d.ethPool.toId());
        (int24 lower, int24 upper) = _range(d.ethPool);
        bool usdc0 = Currency.unwrap(d.ethPool.currency0) == address(d.usdc);
        return LiquidityAmounts.getLiquidityForAmounts(
            sqrtP,
            TickMath.getSqrtPriceAtTick(lower),
            TickMath.getSqrtPriceAtTick(upper),
            usdc0 ? usdcAmount : 1000e18,
            usdc0 ? 1000e18 : usdcAmount
        );
    }

    function _lpCall(PoolKey memory key, uint128 liquidity, bool add) internal view returns (bytes memory) {
        (int24 lower, int24 upper) = _range(key);
        return add
            ? abi.encodeCall(
                GuardedLiquidityRouter.addLiquidity,
                (key, lower, upper, liquidity, type(uint128).max, type(uint128).max, block.timestamp + 60)
            )
            : abi.encodeCall(GuardedLiquidityRouter.removeLiquidity, (key, lower, upper, liquidity, 0, 0, block.timestamp + 60));
    }

    function _exec(bytes memory call) internal returns (bytes memory) {
        vm.prank(session);
        return d.account.execute(address(d.liquidityRouter), 0, call);
    }

    function _lp(PoolKey memory key, uint128 liquidity, bool add) internal returns (int128, int128) {
        return abi.decode(_exec(_lpCall(key, liquidity, add)), (int128, int128));
    }

    function _addLp(bytes memory reason) internal view returns (bytes memory) {
        return _hookErr(IHooks.beforeAddLiquidity.selector, reason);
    }

    /// @dev Selector of the hook's own error inside the PoolManager's WrappedError.
    function _hookReason(bytes memory call) internal returns (bytes4) {
        vm.prank(session);
        (bool ok, bytes memory err) = address(d.account).call(call);
        assertFalse(ok);
        (,, bytes memory reason,) = abi.decode(_stripSelector(err), (address, bytes4, bytes, bytes));
        return bytes4(reason);
    }

    function test_sessionAddsAndRemovesLiquidity() public {
        address acct = address(d.account);
        (uint256 usdc0, uint256 weth0) = (d.usdc.balanceOf(acct), d.weth.balanceOf(acct));
        uint128 liquidity = _liquidity(1000e6);
        (int128 a0, int128 a1) = _lp(d.ethPool, liquidity, true);
        assertLt(a0, 0);
        assertLt(a1, 0);
        // The hook values exactly what the pool took.
        uint256 usd = d.registry.usdValue(Currency.unwrap(d.ethPool.currency0), uint256(-int256(a0)))
            + d.registry.usdValue(Currency.unwrap(d.ethPool.currency1), uint256(-int256(a1)));
        assertEq(d.registry.spentToday(acct), usd);
        assertGt(usd, 1000e8);
        assertLt(usd, 2500e8);

        _lp(d.ethPool, liquidity, false);
        assertApproxEqAbs(d.usdc.balanceOf(acct), usdc0, 1);
        assertApproxEqAbs(d.weth.balanceOf(acct), weth0, 1);
        assertEq(d.registry.spentToday(acct), usd);
    }

    function test_revert_addLiquidityTooLarge() public {
        (int24 lower, int24 upper) = _range(d.ethPool);
        bytes memory call = abi.encodeCall(
            AgentAccount.execute,
            (
                address(d.liquidityRouter),
                0,
                abi.encodeCall(
                    GuardedLiquidityRouter.addLiquidity,
                    (d.ethPool, lower, upper, _liquidity(3000e6), type(uint128).max, type(uint128).max, block.timestamp)
                )
            )
        );
        assertEq(_hookReason(call), GuardHook.TradeTooLarge.selector);
    }

    function test_revert_addLiquidityPastDailyCap() public {
        _setDailyCap(3000e8);
        _lp(d.ethPool, _liquidity(1000e6), true);
        (int24 lower, int24 upper) = _range(d.ethPool);
        bytes memory call = abi.encodeCall(
            AgentAccount.execute,
            (
                address(d.liquidityRouter),
                0,
                abi.encodeCall(
                    GuardedLiquidityRouter.addLiquidity,
                    (d.ethPool, lower, upper, _liquidity(1000e6), type(uint128).max, type(uint128).max, block.timestamp)
                )
            )
        );
        assertEq(_hookReason(call), MandateRegistry.DailyCapExceeded.selector);
    }

    function test_revert_addLiquidityWhileAgentPaused() public {
        d.registry.setPaused(address(d.account), true);
        bytes memory call = _lpCall(d.ethPool, _liquidity(1000e6), true);
        vm.expectRevert(_addLp(abi.encodeWithSelector(GuardHook.AgentPaused.selector, address(d.account))));
        _exec(call);
    }

    function test_revert_addLiquidityWhileAccountPaused() public {
        d.account.setPaused(true);
        bytes memory call = _lpCall(d.ethPool, _liquidity(1000e6), true);
        vm.expectRevert(SessionRules.AccountPaused.selector);
        _exec(call);
    }

    function test_revert_addLiquidityAgentNotActive() public {
        MandateRegistry.Mandate memory m = d.registry.mandateOf(address(d.account));
        m.active = false;
        d.registry.setMandate(address(d.account), m);
        bytes memory call = _lpCall(d.ethPool, _liquidity(1000e6), true);
        vm.expectRevert(_addLp(abi.encodeWithSelector(GuardHook.AgentNotActive.selector, address(d.account))));
        _exec(call);
    }

    function test_revert_addLiquidityPairNotAllowed() public {
        (address t0, address t1) = (Currency.unwrap(d.btcPool.currency0), Currency.unwrap(d.btcPool.currency1));
        bytes memory call = _lpCall(d.btcPool, 1e9, true);
        vm.expectRevert(_addLp(abi.encodeWithSelector(GuardHook.PairNotAllowed.selector, t0, t1)));
        _exec(call);
    }

    function test_revert_addLiquidityPoolNotAllowed() public {
        bytes32 id = PoolId.unwrap(d.ethPool.toId());
        d.registry.setPool(id, false);
        bytes memory call = _lpCall(d.ethPool, _liquidity(1000e6), true);
        vm.expectRevert(_addLp(abi.encodeWithSelector(GuardHook.PoolNotAllowed.selector, id)));
        _exec(call);
    }

    function test_removeLiquidityStaysOpenWhenStopped() public {
        uint128 liquidity = _liquidity(1000e6);
        _lp(d.ethPool, liquidity, true);
        MandateRegistry.Mandate memory m = d.registry.mandateOf(address(d.account));
        (m.active, m.paused) = (false, true);
        d.registry.setMandate(address(d.account), m);
        d.registry.setGlobalPaused(true);
        d.registry.setPool(PoolId.unwrap(d.ethPool.toId()), false);
        d.account.setPaused(true);
        (int128 a0, int128 a1) = _lp(d.ethPool, liquidity, false);
        assertGt(a0, 0);
        assertGt(a1, 0);
    }

    function test_revert_unlistedLiquidityRouter() public {
        // A third-party LP router, even with the agent in hookData.
        PoolModifyLiquidityTest other = new PoolModifyLiquidityTest(d.manager);
        (int24 lower, int24 upper) = _range(d.ethPool);
        bytes32 salt = bytes32(uint256(uint160(address(d.account))));
        vm.expectRevert(_addLp(abi.encodeWithSelector(GuardHook.RouterNotAllowed.selector, address(other))));
        other.modifyLiquidity(d.ethPool, ModifyLiquidityParams(lower, upper, 1e9, salt), abi.encode(address(d.account)));

        d.registry.setLiquidityRouter(address(d.liquidityRouter), false);
        bytes memory call = _lpCall(d.ethPool, _liquidity(1000e6), true);
        vm.expectRevert(_addLp(abi.encodeWithSelector(GuardHook.RouterNotAllowed.selector, address(d.liquidityRouter))));
        _exec(call);
    }

    function test_revert_positionNotPinnedToAgent() public {
        PoolModifyLiquidityTest other = new PoolModifyLiquidityTest(d.manager);
        d.registry.setLiquidityRouter(address(other), true);
        (int24 lower, int24 upper) = _range(d.ethPool);
        vm.expectRevert(
            _addLp(abi.encodeWithSelector(GuardHook.PositionNotAgent.selector, bytes32(0), address(d.account)))
        );
        other.modifyLiquidity(d.ethPool, ModifyLiquidityParams(lower, upper, 1e9, 0), abi.encode(address(d.account)));
        vm.expectRevert(
            _hookErr(
                IHooks.beforeRemoveLiquidity.selector,
                abi.encodeWithSelector(GuardHook.PositionNotAgent.selector, bytes32(0), address(d.account))
            )
        );
        other.modifyLiquidity(d.ethPool, ModifyLiquidityParams(lower, upper, -1e9, 0), abi.encode(address(d.account)));
    }

    function test_otherCallerCannotRemoveAgentPosition() public {
        uint128 liquidity = _liquidity(1000e6);
        _lp(d.ethPool, liquidity, true);
        (int24 lower, int24 upper) = _range(d.ethPool);
        // The router keys positions by caller, so the attacker reaches only its own (empty) position.
        vm.prank(attacker);
        vm.expectRevert();
        d.liquidityRouter.removeLiquidity(d.ethPool, lower, upper, liquidity, 0, 0, block.timestamp);
        _lp(d.ethPool, liquidity, false);
    }

    function test_revert_liquidityRouterRejectsUnhookedPool() public {
        PoolKey memory bare = d.ethPool;
        bare.hooks = IHooks(address(0));
        bytes memory call = _lpCall(bare, 1e9, true);
        vm.expectRevert(abi.encodeWithSelector(GuardedLiquidityRouter.WrongHook.selector, address(0)));
        _exec(call);
    }

    function test_revert_addLiquidityTooMuchPaid() public {
        (int24 lower, int24 upper) = _range(d.ethPool);
        bytes memory call = abi.encodeCall(
            GuardedLiquidityRouter.addLiquidity, (d.ethPool, lower, upper, _liquidity(1000e6), 1, 1, block.timestamp)
        );
        vm.prank(session);
        vm.expectPartialRevert(GuardedLiquidityRouter.TooMuchPaid.selector);
        d.account.execute(address(d.liquidityRouter), 0, call);
    }

    function test_revert_removeLiquidityTooLittleReceived() public {
        uint128 liquidity = _liquidity(1000e6);
        _lp(d.ethPool, liquidity, true);
        (int24 lower, int24 upper) = _range(d.ethPool);
        bytes memory call = abi.encodeCall(
            GuardedLiquidityRouter.removeLiquidity,
            (d.ethPool, lower, upper, liquidity, type(uint128).max, 0, block.timestamp)
        );
        vm.prank(session);
        vm.expectPartialRevert(GuardedLiquidityRouter.TooLittleReceived.selector);
        d.account.execute(address(d.liquidityRouter), 0, call);
    }

    function _afterSwap(IERC20 tokenIn, uint128 amountIn, uint128 amountOut) internal {
        bool zeroForOne = Currency.unwrap(d.ethPool.currency0) == address(tokenIn);
        BalanceDelta delta = zeroForOne
            ? toBalanceDelta(-int128(amountIn), int128(amountOut))
            : toBalanceDelta(int128(amountOut), -int128(amountIn));
        vm.prank(address(d.manager));
        d.hook.afterSwap(
            address(d.router),
            d.ethPool,
            SwapParams(zeroForOne, -int256(uint256(amountIn)), 0),
            delta,
            abi.encode(address(d.account), address(d.account))
        );
    }

    function _stripSelector(bytes memory err) internal pure returns (bytes memory out) {
        out = new bytes(err.length - 4);
        for (uint256 i; i < out.length; i++) {
            out[i] = err[i + 4];
        }
    }
}
