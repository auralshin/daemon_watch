// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";

contract MockV3Pool {
    uint256 public debt;
    uint256 public hf;

    function set(uint256 debt_, uint256 hf_) external {
        (debt, hf) = (debt_, hf_);
    }

    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        return (1e8, debt, 0, 8000, 7500, hf);
    }
}

contract MockV4Spoke {
    uint256 public debt;
    uint256 public hf;

    function set(uint256 debt_, uint256 hf_) external {
        (debt, hf) = (debt_, hf_);
    }

    function getUserAccountData(address)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256)
    {
        return (0, 0.8e18, hf, 1e26, debt, 1, debt > 0 ? 1 : 0);
    }
}

contract HealthFactorCheckTest is Test {
    HealthFactorCheck hc;
    MockV3Pool pool;
    MockV4Spoke spoke;
    address acct = makeAddr("account");

    function setUp() public {
        hc = new HealthFactorCheck();
        pool = new MockV3Pool();
        spoke = new MockV4Spoke();
        hc.set(acct, address(pool), HealthFactorCheck.Kind.V3, 1.6e18, type(uint256).max);
        hc.set(acct, address(spoke), HealthFactorCheck.Kind.V4, 1.6e18, type(uint256).max);
    }

    function test_v3AboveFloorPasses() public {
        pool.set(1, 1.6e18);
        hc.check(acct, address(pool), false);
    }

    function test_revert_v3BelowFloor() public {
        pool.set(1, 1.59e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.HealthFactorBelowFloor.selector, 1.59e18, 1.6e18));
        hc.check(acct, address(pool), false);
    }

    function test_noDebtPassesWhateverHf() public {
        pool.set(0, 0);
        spoke.set(0, 0);
        hc.check(acct, address(pool), false);
        hc.check(acct, address(spoke), false);
    }

    function test_revert_v4ReadsHfAtIndex2() public {
        spoke.set(1e27, 1.2e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.HealthFactorBelowFloor.selector, 1.2e18, 1.6e18));
        hc.check(acct, address(spoke), false);
    }

    function test_v4AboveFloorPasses() public {
        spoke.set(1e27, 2e18);
        hc.check(acct, address(spoke), false);
    }

    function test_revert_wrongKindForVenue() public {
        hc.set(acct, address(spoke), HealthFactorCheck.Kind.V3, 1.6e18, type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.BadAccountData.selector, address(spoke)));
        hc.check(acct, address(spoke), false);
    }

    function test_revert_unconfigured() public {
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.NotConfigured.selector, acct, address(0xBEEF)));
        hc.check(acct, address(0xBEEF), false);
    }

    function test_revert_debtCapV3() public {
        hc.set(acct, address(pool), HealthFactorCheck.Kind.V3, 1.6e18, 1000e8);
        pool.set(1000e8 + 1, 5e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtCapExceeded.selector, 1000e8 + 1, 1000e8));
        hc.check(acct, address(pool), false);
    }

    function test_debtCapV4ConvertsRayValueToUsd8() public {
        hc.set(acct, address(spoke), HealthFactorCheck.Kind.V4, 1.6e18, 1000e8);
        // $1,000 is 1000e26 value units, RAY-scaled.
        spoke.set(1000e26 * 1e27, 5e18);
        hc.check(acct, address(spoke), false);
        spoke.set(1000e26 * 1e27 + 1, 5e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtCapExceeded.selector, 1000e8 + 1, 1000e8));
        hc.check(acct, address(spoke), false);
    }

    function test_revert_pausedWithDebt() public {
        pool.set(1, 5e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtWhilePaused.selector, 1));
        hc.check(acct, address(pool), true);
        pool.set(0, 0);
        hc.check(acct, address(pool), true);
    }

    function test_revert_setIsOwnerOnly() public {
        vm.prank(acct);
        vm.expectRevert(HealthFactorCheck.NotOwner.selector);
        hc.set(acct, address(pool), HealthFactorCheck.Kind.V3, 1e18, 0);
    }
}
