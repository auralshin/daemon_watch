// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {AgentAccount} from "../src/AgentAccount.sol";
import {GuardedRouter} from "../src/GuardedRouter.sol";
import {GuardedLiquidityRouter} from "../src/GuardedLiquidityRouter.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";
import {MandateRegistry, IPriceFeed} from "../src/MandateRegistry.sol";
import {IAaveV3Pool, IAaveV4Spoke} from "../src/interfaces/IAave.sol";

/// @notice Runs script/Deploy.s.sol in FORK mode on a mainnet fork. Skipped without MAINNET_RPC_URL.
contract DeployForkTest is Test {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant WBTC = 0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599;
    address constant POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address constant SPOKE = 0x94e7A5dCbE816e498b89aB752661904E2F56c485;
    address constant ETH_USD = 0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419;
    address constant BTC_USD = 0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c;

    address session = makeAddr("session");

    function test_forkDeployScript() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url, 26516394);
        // The script writes deployments/<chainid>.json; a throwaway id keeps a local 31337 fork's file safe.
        vm.chainId(926_516);

        uint256 pk = uint256(keccak256("deployer"));
        address owner = vm.addr(pk);
        (, int256 ethUsd,,,) = IPriceFeed(ETH_USD).latestRoundData();
        (, int256 btcUsd,,,) = IPriceFeed(BTC_USD).latestRoundData();
        vm.setEnv("PRIVATE_KEY", vm.toString(pk));
        vm.setEnv("AGENT_SESSION_ADDRESS", vm.toString(session));
        vm.setEnv("MANDATE_HASH", vm.toString(keccak256("mandate")));
        vm.setEnv("FORK", "true");
        vm.setEnv("POOL_MANAGER", "0x000000000004444c5dc75cB358380D2e3dE08A90");
        vm.setEnv("WETH", vm.toString(WETH));
        vm.setEnv("USDC", vm.toString(USDC));
        vm.setEnv("WBTC", vm.toString(WBTC));
        vm.setEnv("AAVE_V3_POOL", vm.toString(POOL));
        vm.setEnv("AAVE_V4_SPOKE", vm.toString(SPOKE));
        vm.setEnv("AAVE_V4_RESERVES", "WETH:0,USDC:7,WBTC:3");
        vm.setEnv("ETH_USD_8", vm.toString(ethUsd));
        vm.setEnv("BTC_USD_8", vm.toString(btcUsd));
        // A non-zero timelock must not block the script's own initial configuration.
        vm.setEnv("TIMELOCK_DELAY", "86400");
        deal(USDC, owner, 2_000_000e6);
        deal(WETH, owner, 1000e18);
        deal(WBTC, owner, 20e8);

        new Deploy().run();
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        string memory json = vm.readFile(path);
        vm.removeFile(path);

        AgentAccount acct = AgentAccount(vm.parseJsonAddress(json, ".account"));
        HealthFactorCheck hc = HealthFactorCheck(vm.parseJsonAddress(json, ".healthCheck"));
        assertEq(vm.parseJsonAddress(json, ".aaveV3Pool"), POOL);
        assertEq(vm.parseJsonAddress(json, ".aaveV4Spoke"), SPOKE);
        assertEq(vm.parseJsonAddress(json, ".usdc"), USDC);
        assertEq(acct.owner(), owner);
        MandateRegistry registry = MandateRegistry(vm.parseJsonAddress(json, ".registry"));
        uint256 version = vm.parseJsonUint(vm.readFile("../harness/mandate.json"), ".version");
        assertEq(registry.mandateOf(address(acct)).policyVersion, version);
        assertEq(registry.delay(), 1 days);
        assertEq(registry.hook(), vm.parseJsonAddress(json, ".hook"));
        address liquidityRouter = vm.parseJsonAddress(json, ".liquidityRouter");
        assertTrue(registry.liquidityRouters(liquidityRouter));
        assertEq(GuardedLiquidityRouter(liquidityRouter).hook(), vm.parseJsonAddress(json, ".hook"));
        assertEq(IERC20(USDC).balanceOf(address(acct)), 50_000e6);
        assertEq(IERC20(WETH).balanceOf(address(acct)), 10e18);
        assertEq(IERC20(WBTC).balanceOf(address(acct)), 0.5e8);
        (HealthFactorCheck.Kind kind, uint256 minHf, uint256 maxDebt) = hc.configOf(address(acct), SPOKE);
        assertEq(uint8(kind), uint8(HealthFactorCheck.Kind.V4));
        assertEq(minHf, 1.6e18);
        assertEq(maxDebt, 20_000e8);
        (bool allowed, bool risky,,,,,) = acct.rules(SPOKE, IAaveV4Spoke.borrow.selector);
        assertTrue(allowed && risky);

        // Session swap through the GuardHook pool seeded at the oracle price.
        PoolKey memory key = PoolKey(
            Currency.wrap(vm.parseJsonAddress(json, ".ethPool.currency0")),
            Currency.wrap(vm.parseJsonAddress(json, ".ethPool.currency1")),
            uint24(vm.parseJsonUint(json, ".ethPool.fee")),
            int24(vm.parseJsonInt(json, ".ethPool.tickSpacing")),
            IHooks(vm.parseJsonAddress(json, ".ethPool.hooks"))
        );
        bool zeroForOne = Currency.unwrap(key.currency0) == USDC;
        address router = vm.parseJsonAddress(json, ".router");
        vm.prank(session);
        bytes memory ret = acct.execute(
            router,
            0,
            abi.encodeCall(GuardedRouter.swap, (key, zeroForOne, 3000e6, 0, address(acct), block.timestamp + 60))
        );
        uint256 expected = 3000e6 * 1e20 / uint256(ethUsd);
        assertApproxEqRel(abi.decode(ret, (uint256)), expected, 0.002e18);
        uint256 swapSpend = registry.spentToday(address(acct));
        assertApproxEqRel(swapSpend, 3000e8, 0.001e18);

        // Session LP on the same pool through the guarded liquidity router: add, then remove.
        (uint160 sqrtP, int24 tick,,) = IPoolManager(vm.parseJsonAddress(json, ".poolManager")).getSlot0(key.toId());
        (int24 lower, int24 upper) = (tick / 10 * 10 - 100, tick / 10 * 10 + 100);
        (uint256 amt0, uint256 amt1) = zeroForOne ? (uint256(1000e6), uint256(1e18)) : (uint256(1e18), uint256(1000e6));
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtP, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amt0, amt1
        );
        vm.startPrank(session);
        acct.execute(USDC, 0, abi.encodeCall(IERC20.approve, (liquidityRouter, 2000e6)));
        acct.execute(WETH, 0, abi.encodeCall(IERC20.approve, (liquidityRouter, 2e18)));
        acct.execute(
            liquidityRouter,
            0,
            abi.encodeCall(
                GuardedLiquidityRouter.addLiquidity,
                (key, lower, upper, liquidity, uint128(amt0 * 2), uint128(amt1 * 2), block.timestamp + 60)
            )
        );
        assertGt(registry.spentToday(address(acct)), swapSpend);
        acct.execute(
            liquidityRouter,
            0,
            abi.encodeCall(GuardedLiquidityRouter.removeLiquidity, (key, lower, upper, liquidity, 0, 0, block.timestamp + 60))
        );
        vm.stopPrank();

        // Aave v3 through the deployed rules: the floor binds before Aave's own limit.
        vm.startPrank(session);
        acct.execute(WETH, 0, abi.encodeCall(IERC20.approve, (POOL, 5e18)));
        acct.execute(POOL, 0, abi.encodeCall(IAaveV3Pool.supply, (WETH, 5e18, address(acct), 0)));
        (uint256 coll,,, uint256 lt,,) = IAaveV3Pool(POOL).getUserAccountData(address(acct));
        uint256 pastFloor = coll * lt / 1e4 * 1e18 / 1.3e18 / 100;
        vm.expectPartialRevert(HealthFactorCheck.HealthFactorBelowFloor.selector);
        acct.execute(POOL, 0, abi.encodeCall(IAaveV3Pool.borrow, (USDC, pastFloor, 2, 0, address(acct))));
        acct.execute(POOL, 0, abi.encodeCall(IAaveV3Pool.borrow, (USDC, pastFloor / 2, 2, 0, address(acct))));
        vm.stopPrank();
    }
}
