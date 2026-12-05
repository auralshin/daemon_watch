// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {AgentAccount, SessionRules} from "../src/AgentAccount.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";
import {GuardedRouter} from "../src/GuardedRouter.sol";
import {GuardedLiquidityRouter} from "../src/GuardedLiquidityRouter.sol";
import {IAaveV3Pool, IAaveV4Spoke} from "../src/interfaces/IAave.sol";

/// @notice Session-key rules shared by the deploy script and the tests, so the tests exercise the deployed policy.
/// The caller must be the account owner and the HealthFactorCheck owner.
abstract contract AccountRules {
    /// @dev harness/mandate.json venues.aave-v3 and aave-v4 min_health_factor.
    uint256 internal constant MIN_HF = 1.6e18;
    /// @dev harness/mandate.json venues.aave-v3 and aave-v4 max_borrow_usd, 8 decimals.
    uint256 internal constant MAX_BORROW_USD = 20_000e8;

    struct Venues {
        address router;
        address liquidityRouter;
        address pool;
        address spoke;
        address weth;
        address usdc;
        address wbtc;
        uint256 wethReserve;
        uint256 usdcReserve;
    }

    function _swapRule(AgentAccount a, address router) internal {
        // PoolKey fills words 0-4, so recipient is word 8.
        _rule(a, router, GuardedRouter.swap.selector, true, 1 << 8, address(0), new bytes32[](0));
    }

    /// @dev The router keys the position to msg.sender and pays out to it, so there is nothing to pin.
    function _liquidityRules(AgentAccount a, address router) internal {
        _rule(a, router, GuardedLiquidityRouter.addLiquidity.selector, true, 0, address(0), new bytes32[](0));
        _rule(a, router, GuardedLiquidityRouter.removeLiquidity.selector, false, 0, address(0), new bytes32[](0));
    }

    /// @dev Mirrors harness/mandate.json: both Aave venues supply WETH and USDC, borrow USDC, floor 1.6.
    function _mandateRules(AgentAccount a, HealthFactorCheck hc, Venues memory v) internal {
        bytes32[] memory spenders = _words(v.router, v.liquidityRouter, v.pool, v.spoke);
        _rule(a, v.weth, IERC20.approve.selector, false, 0, address(0), spenders);
        _rule(a, v.usdc, IERC20.approve.selector, false, 0, address(0), spenders);
        _rule(a, v.wbtc, IERC20.approve.selector, false, 0, address(0), spenders);

        bytes32[] memory v3Borrow = new bytes32[](1);
        v3Borrow[0] = _word(v.usdc);
        _lendingRules(
            a,
            v.pool,
            [
                IAaveV3Pool.supply.selector,
                IAaveV3Pool.withdraw.selector,
                IAaveV3Pool.borrow.selector,
                IAaveV3Pool.repay.selector,
                IAaveV3Pool.setUserUseReserveAsCollateral.selector
            ],
            [uint32(1 << 2), 1 << 2, 1 << 4, 1 << 3, 0],
            address(hc),
            _words(v.weth, v.usdc),
            v3Borrow
        );
        hc.set(address(a), v.pool, HealthFactorCheck.Kind.V3, MIN_HF, MAX_BORROW_USD);
        // v3 supply(asset, amount, onBehalfOf, referralCode), borrow(asset, amount, rateMode, referralCode, onBehalfOf),
        // repay(asset, amount, rateMode, onBehalfOf): variable rate (2) and no referral (0) only.
        _exact(a, v.pool, IAaveV3Pool.supply.selector, 3, 0);
        _exact(a, v.pool, IAaveV3Pool.borrow.selector, 2, 2);
        _exact(a, v.pool, IAaveV3Pool.borrow.selector, 3, 0);
        _exact(a, v.pool, IAaveV3Pool.repay.selector, 2, 2);

        bytes32[] memory v4Borrow = new bytes32[](1);
        v4Borrow[0] = bytes32(v.usdcReserve);
        bytes32[] memory v4Supply = new bytes32[](2);
        (v4Supply[0], v4Supply[1]) = (bytes32(v.wethReserve), bytes32(v.usdcReserve));
        _lendingRules(
            a,
            v.spoke,
            [
                IAaveV4Spoke.supply.selector,
                IAaveV4Spoke.withdraw.selector,
                IAaveV4Spoke.borrow.selector,
                IAaveV4Spoke.repay.selector,
                IAaveV4Spoke.setUsingAsCollateral.selector
            ],
            [uint32(1 << 2), 1 << 2, 1 << 2, 1 << 2, 1 << 2],
            address(hc),
            v4Supply,
            v4Borrow
        );
        hc.set(address(a), v.spoke, HealthFactorCheck.Kind.V4, MIN_HF, MAX_BORROW_USD);
    }

    /// @dev Order: supply, withdraw, borrow, repay, collateral toggle. Asset or reserveId is word 0.
    /// The toggle rule cannot tell on from off, so it is treated as risk-increasing and post-checked.
    /// Withdraw stays open while paused, but its post-check then rejects any debt (off-chain: withdraw with no debt).
    function _lendingRules(
        AgentAccount a,
        address target,
        bytes4[5] memory sel,
        uint32[5] memory pin,
        address check,
        bytes32[] memory supplySet,
        bytes32[] memory borrowSet
    ) internal {
        bool[5] memory risky = [false, false, true, false, true];
        bool[5] memory checked = [false, true, true, false, true];
        for (uint256 i; i < 5; ++i) {
            bytes32[] memory set = i == 2 || i == 3 ? borrowSet : supplySet;
            _rule(a, target, sel[i], risky[i], pin[i], checked[i] ? check : address(0), set);
        }
    }

    /// @dev A non-empty set constrains word 0.
    function _rule(
        AgentAccount a,
        address target,
        bytes4 selector,
        bool riskIncreasing,
        uint32 pinSelfMask,
        address postCheck,
        bytes32[] memory set
    ) internal {
        a.setRule(
            target,
            selector,
            SessionRules.Rule({
                allowed: true,
                riskIncreasing: riskIncreasing,
                hasSet: set.length > 0,
                setArg: 0,
                pinSelfMask: pinSelfMask,
                exactMask: 0,
                postCheck: postCheck
            })
        );
        for (uint256 i; i < set.length; ++i) {
            a.setAllowedValue(target, selector, set[i], true);
        }
    }

    /// @dev Adds an exact-value constraint on word `arg` to an existing rule.
    function _exact(AgentAccount a, address target, bytes4 selector, uint256 arg, uint256 value) internal {
        (bool allowed, bool risky, bool hasSet, uint8 setArg, uint32 pinSelfMask, uint32 exactMask, address postCheck) =
            a.rules(target, selector);
        a.setRule(
            target,
            selector,
            SessionRules.Rule(allowed, risky, hasSet, setArg, pinSelfMask, exactMask | uint32(1 << arg), postCheck)
        );
        a.setExactValue(target, selector, arg, bytes32(value));
    }

    function _word(address x) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(x)));
    }

    function _words(address x, address y) internal pure returns (bytes32[] memory w) {
        w = new bytes32[](2);
        (w[0], w[1]) = (_word(x), _word(y));
    }

    function _words(address x, address y, address z, address u) internal pure returns (bytes32[] memory w) {
        w = new bytes32[](4);
        (w[0], w[1], w[2], w[3]) = (_word(x), _word(y), _word(z), _word(u));
    }
}
