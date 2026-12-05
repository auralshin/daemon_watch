// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {DemoBase} from "./DemoBase.sol";
import {LocalTextResolver} from "../src/demo/LocalTextResolver.sol";
import {IAaveV4Spoke} from "../src/interfaces/IAave.sol";

/// @notice Env contract (FORK-only names are ignored otherwise):
///   PRIVATE_KEY            deployer; owns every contract (required)
///   AGENT_SESSION_ADDRESS  agent session key address (required)
///   MANDATE_HASH           keccak256 of the harness/mandate.json bytes (required); the policy version is read from that file
///   FORK                   true on the mainnet fork: real tokens and Aave, nothing minted. Default false: DemoTokens.
///   POOL_MANAGER           existing Uniswap v4 PoolManager; required with FORK, otherwise a new one is deployed if unset
///   WETH, USDC, WBTC       FORK: token addresses. The deployer must already hold them (harness/scripts/fork-setup.ts):
///                          at least 1,550,000 USDC, 10 WETH + $1M of WETH, 0.5 WBTC + $500k of WBTC
///   AAVE_V3_POOL           FORK: Aave v3 Pool
///   AAVE_V4_SPOKE          FORK: Aave v4 Spoke
///   AAVE_V4_RESERVES       FORK: "WETH:0,USDC:7,WBTC:3"; each id must match getReserve(id).underlying on the fork
///   ETH_USD_8, BTC_USD_8   FORK: 8-decimal start prices for the demo feeds and pools (the setup script reads them)
///   MAX_ORACLE_AGE         seconds, default 30 days
///   TIMELOCK_DELAY         seconds a mandate-widening registry change waits (MandateRegistry), default 0 (off);
///                          set last, after the initial configuration
///   DEPLOY_LOCAL_RESOLVER  default false
/// Writes deployments/<chainId>.json (includes liquidityRouter, the GuardedLiquidityRouter for agent LP).
contract Deploy is Script, DemoBase {
    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address owner = vm.addr(pk);
        address session = vm.envAddress("AGENT_SESSION_ADDRESS");
        bytes32 mandateHash = vm.envBytes32("MANDATE_HASH");
        uint64 version = uint64(vm.parseJsonUint(vm.readFile("../harness/mandate.json"), ".version"));
        bool fork = vm.envOr("FORK", false);
        address pm = vm.envOr("POOL_MANAGER", address(0));
        uint256 maxAge = vm.envOr("MAX_ORACLE_AGE", uint256(30 days));
        uint256 timelockDelay = vm.envOr("TIMELOCK_DELAY", uint256(0));
        bool localResolver = vm.envOr("DEPLOY_LOCAL_RESOLVER", false);
        uint256 startBlock = block.number;

        Demo memory d;
        Venues memory v;
        Market memory m;
        if (fork) {
            require(pm != address(0), "FORK needs POOL_MANAGER");
            m = Market(
                IERC20(vm.envAddress("USDC")),
                IERC20(vm.envAddress("WETH")),
                IERC20(vm.envAddress("WBTC")),
                vm.envInt("ETH_USD_8"),
                vm.envInt("BTC_USD_8")
            );
            v = _forkVenues(m);
        }

        vm.startBroadcast(pk);
        if (fork) {
            d = _deployForkDemo(IPoolManager(pm), owner, CREATE2_FACTORY, session, mandateHash, version, maxAge, m);
            v.router = address(d.router);
            v.liquidityRouter = address(d.liquidityRouter);
            _mandateRules(d.account, d.healthCheck, v);
        } else {
            if (pm == address(0)) pm = address(new PoolManager(owner));
            d = _deployDemo(IPoolManager(pm), owner, CREATE2_FACTORY, session, mandateHash, version, maxAge);
        }
        address resolver = localResolver ? address(new LocalTextResolver()) : address(0);
        if (timelockDelay != 0) d.registry.setDelay(timelockDelay);
        vm.stopBroadcast();

        string memory o = "deploy";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeUint(o, "startBlock", startBlock);
        vm.serializeAddress(o, "owner", owner);
        vm.serializeAddress(o, "sessionKey", session);
        vm.serializeAddress(o, "poolManager", pm);
        vm.serializeAddress(o, "registry", address(d.registry));
        vm.serializeAddress(o, "hook", address(d.hook));
        vm.serializeAddress(o, "router", address(d.router));
        vm.serializeAddress(o, "liquidityRouter", address(d.liquidityRouter));
        vm.serializeAddress(o, "account", address(d.account));
        vm.serializeAddress(o, "usdc", address(d.usdc));
        vm.serializeAddress(o, "weth", address(d.weth));
        vm.serializeAddress(o, "wbtc", address(d.wbtc));
        vm.serializeAddress(o, "usdcFeed", address(d.usdcFeed));
        vm.serializeAddress(o, "wethFeed", address(d.wethFeed));
        vm.serializeAddress(o, "wbtcFeed", address(d.wbtcFeed));
        vm.serializeAddress(o, "localResolver", resolver);
        vm.serializeAddress(o, "healthCheck", address(d.healthCheck));
        vm.serializeAddress(o, "aaveV3Pool", v.pool);
        vm.serializeAddress(o, "aaveV4Spoke", v.spoke);
        vm.serializeString(o, "ethPool", _key(d.ethPool));
        string memory json = vm.serializeString(o, "btcPool", _key(d.btcPool));

        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);
        console2.log("wrote", path);
    }

    /// @dev Reads the Aave env and checks every reserve id on-chain before anything is broadcast.
    function _forkVenues(Market memory m) internal view returns (Venues memory v) {
        (v.pool, v.spoke) = (vm.envAddress("AAVE_V3_POOL"), vm.envAddress("AAVE_V4_SPOKE"));
        (v.weth, v.usdc, v.wbtc) = (address(m.weth), address(m.usdc), address(m.wbtc));
        (bool hasWeth, bool hasUsdc) = (false, false);
        string[] memory pairs = vm.split(vm.envString("AAVE_V4_RESERVES"), ",");
        for (uint256 i; i < pairs.length; ++i) {
            string[] memory kv = vm.split(pairs[i], ":");
            require(kv.length == 2, "AAVE_V4_RESERVES: want SYMBOL:id");
            uint256 id = vm.parseUint(kv[1]);
            address token = _token(kv[0], v);
            (address underlying,,,,,,) = IAaveV4Spoke(v.spoke).getReserve(id);
            require(underlying == token, "AAVE_V4_RESERVES: id does not match token on the spoke");
            if (token == v.weth) (v.wethReserve, hasWeth) = (id, true);
            if (token == v.usdc) (v.usdcReserve, hasUsdc) = (id, true);
        }
        require(hasWeth && hasUsdc, "AAVE_V4_RESERVES: needs WETH and USDC");
    }

    function _token(string memory symbol, Venues memory v) internal pure returns (address) {
        bytes32 h = keccak256(bytes(symbol));
        if (h == keccak256("WETH")) return v.weth;
        if (h == keccak256("USDC")) return v.usdc;
        if (h == keccak256("WBTC")) return v.wbtc;
        revert("AAVE_V4_RESERVES: unknown symbol");
    }

    function _key(PoolKey memory k) internal returns (string memory) {
        string memory o = vm.toString(Currency.unwrap(k.currency0));
        vm.serializeAddress(o, "currency0", Currency.unwrap(k.currency0));
        vm.serializeAddress(o, "currency1", Currency.unwrap(k.currency1));
        vm.serializeUint(o, "fee", k.fee);
        vm.serializeInt(o, "tickSpacing", k.tickSpacing);
        return vm.serializeAddress(o, "hooks", address(k.hooks));
    }
}
