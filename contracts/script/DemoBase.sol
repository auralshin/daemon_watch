// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {FullMath} from "v4-core/libraries/FullMath.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {FixedPointMathLib} from "solmate/src/utils/FixedPointMathLib.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";

import {MandateRegistry, IPriceFeed} from "../src/MandateRegistry.sol";
import {GuardHook} from "../src/GuardHook.sol";
import {GuardedRouter} from "../src/GuardedRouter.sol";
import {GuardedLiquidityRouter} from "../src/GuardedLiquidityRouter.sol";
import {AgentAccount} from "../src/AgentAccount.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";
import {DemoPriceFeed} from "../src/demo/DemoPriceFeed.sol";
import {AccountRules} from "./AccountRules.sol";

/// @notice Deploys the full demo stack. Shared by the deploy script and the tests.
abstract contract DemoBase is AccountRules {
    using PoolIdLibrary for PoolKey;

    uint24 internal constant FEE = 500;
    int24 internal constant TICK_SPACING = 10;
    int24 internal constant RANGE_TICKS = 1000; // about +/-10% around the start price
    uint256 internal constant FORK_ETH_POOL_USDC = 1_000_000e6;
    uint256 internal constant FORK_BTC_POOL_USDC = 500_000e6;
    /// @dev harness/mandate.json portfolio.max_daily_turnover_usd, 8 decimals.
    uint256 internal constant MAX_DAILY_USD = 500_000e8;

    struct Demo {
        IPoolManager manager;
        IERC20 usdc;
        IERC20 weth;
        IERC20 wbtc;
        DemoPriceFeed usdcFeed;
        DemoPriceFeed wethFeed;
        DemoPriceFeed wbtcFeed;
        MandateRegistry registry;
        GuardHook hook;
        GuardedRouter router;
        AgentAccount account;
        HealthFactorCheck healthCheck;
        GuardedLiquidityRouter liquidityRouter;
        PoolKey ethPool;
        PoolKey btcPool;
    }

    /// @notice Tokens and 8-decimal start prices for the demo feeds and pools.
    struct Market {
        IERC20 usdc;
        IERC20 weth;
        IERC20 wbtc;
        int256 ethUsd8;
        int256 btcUsd8;
    }

    /// @param owner human owner; must be the caller of every deployment (the broadcaster in scripts)
    /// @param create2Deployer CREATE2 factory in scripts, address(this) in tests
    function _deployDemo(
        IPoolManager manager,
        address owner,
        address create2Deployer,
        address sessionKey,
        bytes32 mandateHash,
        uint64 policyVersion,
        uint256 maxOracleAge
    ) internal returns (Demo memory d) {
        DemoToken usdc = new DemoToken("Demo USD Coin", "USDC", 6);
        DemoToken weth = new DemoToken("Demo Wrapped Ether", "WETH", 18);
        DemoToken wbtc = new DemoToken("Demo Wrapped Bitcoin", "WBTC", 8);
        usdc.mint(owner, 100_000_000e6);
        weth.mint(owner, 50_000e18);
        wbtc.mint(owner, 1000e8);
        Market memory m = Market(IERC20(address(usdc)), IERC20(address(weth)), IERC20(address(wbtc)), 3000e8, 60_000e8);
        d = _deployStack(manager, owner, create2Deployer, sessionKey, mandateHash, policyVersion, maxOracleAge, m);

        d.ethPool = _pool(d, d.usdc, d.weth, 10_000_000e6, 3_334e18);
        d.btcPool = _pool(d, d.usdc, d.wbtc, 1_000_000e6, 17e8);

        usdc.mint(address(d.account), 50_000e6);
        weth.mint(address(d.account), 10e18);
        wbtc.mint(address(d.account), 1e8);
        _routerAllowances(d);
    }

    /// @notice Mainnet fork: real tokens the owner already holds (harness/scripts/fork-setup.ts funds it), no minting.
    /// Needs at least 1,550,000 USDC, 10 WETH and 0.5 WBTC plus the WETH and WBTC side of the pool seeds.
    function _deployForkDemo(
        IPoolManager manager,
        address owner,
        address create2Deployer,
        address sessionKey,
        bytes32 mandateHash,
        uint64 policyVersion,
        uint256 maxOracleAge,
        Market memory m
    ) internal returns (Demo memory d) {
        d = _deployStack(manager, owner, create2Deployer, sessionKey, mandateHash, policyVersion, maxOracleAge, m);

        d.usdc.transfer(address(d.account), 50_000e6);
        d.weth.transfer(address(d.account), 10e18);
        d.wbtc.transfer(address(d.account), 0.5e8);
        // The USDC amount binds liquidity; offering the whole WETH/WBTC balance only caps the other side.
        d.ethPool = _pool(d, d.usdc, d.weth, FORK_ETH_POOL_USDC, d.weth.balanceOf(owner));
        d.btcPool = _pool(d, d.usdc, d.wbtc, FORK_BTC_POOL_USDC, d.wbtc.balanceOf(owner));
        _routerAllowances(d);
    }

    function _deployStack(
        IPoolManager manager,
        address owner,
        address create2Deployer,
        address sessionKey,
        bytes32 mandateHash,
        uint64 policyVersion,
        uint256 maxOracleAge,
        Market memory m
    ) private returns (Demo memory d) {
        d.manager = manager;
        (d.usdc, d.weth, d.wbtc) = (m.usdc, m.weth, m.wbtc);
        d.usdcFeed = new DemoPriceFeed(1e8);
        d.wethFeed = new DemoPriceFeed(m.ethUsd8);
        d.wbtcFeed = new DemoPriceFeed(m.btcUsd8);

        d.registry = new MandateRegistry(maxOracleAge);
        d.registry.setFeed(address(d.usdc), IPriceFeed(address(d.usdcFeed)));
        d.registry.setFeed(address(d.weth), IPriceFeed(address(d.wethFeed)));
        d.registry.setFeed(address(d.wbtc), IPriceFeed(address(d.wbtcFeed)));

        (address hookAddr, bytes32 salt) = _mineHookSalt(
            create2Deployer,
            Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
                | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG,
            keccak256(abi.encodePacked(type(GuardHook).creationCode, abi.encode(manager, d.registry)))
        );
        d.hook = new GuardHook{salt: salt}(manager, d.registry);
        require(address(d.hook) == hookAddr, "hook address mismatch");
        d.registry.setHook(address(d.hook));

        d.router = new GuardedRouter(manager, address(d.hook));
        d.registry.setRouter(address(d.router), true);
        d.account = new AgentAccount(owner, sessionKey);
        _swapRule(d.account, address(d.router));
        d.liquidityRouter = new GuardedLiquidityRouter(manager, address(d.hook));
        d.registry.setLiquidityRouter(address(d.liquidityRouter), true);
        _liquidityRules(d.account, address(d.liquidityRouter));
        d.healthCheck = new HealthFactorCheck();

        d.registry.setMandate(
            address(d.account),
            MandateRegistry.Mandate({
                active: true,
                paused: false,
                policyVersion: policyVersion,
                maxTradeUsd: 5000e8,
                maxOracleDeviationBps: 50,
                maxSlippageBps: 30,
                mandateHash: mandateHash,
                maxDailyUsd: MAX_DAILY_USD
            })
        );
        d.registry.setPair(address(d.account), address(d.usdc), address(d.weth), true);

        // The owner seeds the pools through the guarded router, exempt from mandate checks.
        d.usdc.approve(address(d.liquidityRouter), type(uint256).max);
        d.weth.approve(address(d.liquidityRouter), type(uint256).max);
        d.wbtc.approve(address(d.liquidityRouter), type(uint256).max);
    }

    /// @dev HookMiner.find rehashes the init code and allocates memory on every try, so its gas grows with the salt
    /// past a block's limit in a script. This hashes the init code once and reuses one scratch buffer.
    function _mineHookSalt(address deployer, uint160 flags, bytes32 initCodeHash)
        internal
        view
        returns (address hookAddr, bytes32 salt)
    {
        for (uint256 i; i < 1_000_000; ++i) {
            assembly ("memory-safe") {
                // keccak256(0xff ++ deployer ++ salt ++ initCodeHash), 85 bytes past the free memory pointer
                let ptr := mload(0x40)
                mstore(ptr, or(shl(248, 0xff), shl(88, deployer)))
                mstore(add(ptr, 0x15), i)
                mstore(add(ptr, 0x35), initCodeHash)
                hookAddr := and(keccak256(ptr, 0x55), 0xffffffffffffffffffffffffffffffffffffffff)
            }
            if (uint160(hookAddr) & Hooks.ALL_HOOK_MASK == flags && hookAddr.code.length == 0) return (hookAddr, bytes32(i));
        }
        revert("no hook salt");
    }

    /// @dev Starting router allowances, set by the owner. In fork mode the session key may also approve known spenders.
    function _routerAllowances(Demo memory d) internal {
        d.account.execute(address(d.usdc), 0, abi.encodeCall(IERC20.approve, (address(d.router), 1_000_000e6)));
        d.account.execute(address(d.weth), 0, abi.encodeCall(IERC20.approve, (address(d.router), 300e18)));
        d.account.execute(address(d.wbtc), 0, abi.encodeCall(IERC20.approve, (address(d.router), 10e8)));
        d.account.execute(address(d.usdc), 0, abi.encodeCall(IERC20.approve, (address(d.liquidityRouter), 1_000_000e6)));
        d.account.execute(address(d.weth), 0, abi.encodeCall(IERC20.approve, (address(d.liquidityRouter), 300e18)));
        d.account.execute(address(d.wbtc), 0, abi.encodeCall(IERC20.approve, (address(d.liquidityRouter), 10e8)));
    }

    function _pool(Demo memory d, IERC20 a, IERC20 b, uint256 amountA, uint256 amountB)
        internal
        returns (PoolKey memory key)
    {
        (IERC20 t0, IERC20 t1, uint256 amt0, uint256 amt1) =
            address(a) < address(b) ? (a, b, amountA, amountB) : (b, a, amountB, amountA);
        key = PoolKey(Currency.wrap(address(t0)), Currency.wrap(address(t1)), FEE, TICK_SPACING, IHooks(address(d.hook)));

        uint160 sqrtP = _sqrtPriceX96(d, t0, t1);
        d.manager.initialize(key, sqrtP);
        d.registry.setPool(PoolId.unwrap(key.toId()), true);

        int24 tick = TickMath.getTickAtSqrtPrice(sqrtP) / TICK_SPACING * TICK_SPACING;
        int24 lower = tick - RANGE_TICKS;
        int24 upper = tick + RANGE_TICKS;
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(
            sqrtP, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), amt0, amt1
        );
        d.liquidityRouter.addLiquidity(key, lower, upper, liquidity, type(uint128).max, type(uint128).max, block.timestamp + 1 hours);
    }

    /// @dev Start price matches the feeds: raw price = usd0 * 10^dec1 / (usd1 * 10^dec0).
    function _sqrtPriceX96(Demo memory d, IERC20 t0, IERC20 t1) internal view returns (uint160) {
        uint256 usd0 = d.registry.usdValue(address(t0), 10 ** t0.decimals());
        uint256 usd1 = d.registry.usdValue(address(t1), 10 ** t1.decimals());
        uint256 priceX192 = FullMath.mulDiv(usd0 * 10 ** t1.decimals(), 1 << 192, usd1 * 10 ** t0.decimals());
        return uint160(FixedPointMathLib.sqrt(priceX192));
    }
}
