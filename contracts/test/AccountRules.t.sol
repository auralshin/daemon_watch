// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {AgentAccount, SessionRules} from "../src/AgentAccount.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";
import {IAaveV3Pool, IAaveV4Spoke} from "../src/interfaces/IAave.sol";
import {AccountRules} from "../script/AccountRules.sol";

/// @dev Accepts every Aave call; debt and HF are set by the test.
contract MockLending {
    uint256 public debt;
    uint256 public hf = type(uint256).max;
    bool public v4;

    constructor(bool v4_) {
        v4 = v4_;
    }

    function set(uint256 debt_, uint256 hf_) external {
        (debt, hf) = (debt_, hf_);
    }

    fallback(bytes calldata) external returns (bytes memory) {
        if (msg.sig != IAaveV3Pool.getUserAccountData.selector) return "";
        return v4 ? abi.encode(0, 0.8e18, hf, 1e26, debt, 1, 0) : abi.encode(1e8, debt, 0, 8000, 7500, hf);
    }
}

/// @notice The deployed rule set against mock venues, so the rules run without a fork.
contract AccountRulesTest is Test, AccountRules {
    AgentAccount acct;
    HealthFactorCheck hc;
    MockLending pool;
    MockLending spoke;
    address session = makeAddr("session");
    address weth = makeAddr("weth");
    address usdc = makeAddr("usdc");

    function setUp() public {
        acct = new AgentAccount(address(this), session);
        hc = new HealthFactorCheck();
        pool = new MockLending(false);
        spoke = new MockLending(true);
        _mandateRules(acct, hc, Venues(makeAddr("router"), makeAddr("liquidityRouter"), address(pool), address(spoke), weth, usdc, makeAddr("wbtc"), 0, 7));
    }

    function _as(address target, bytes memory data) internal {
        vm.prank(session);
        acct.execute(target, 0, data);
    }

    function test_pausedWithdrawWithoutDebtPasses() public {
        acct.setPaused(true);
        _as(address(pool), abi.encodeCall(IAaveV3Pool.withdraw, (weth, 1e18, address(acct))));
        _as(address(spoke), abi.encodeCall(IAaveV4Spoke.withdraw, (0, 1e18, address(acct))));
    }

    function test_revert_pausedWithdrawWithDebt() public {
        pool.set(100e8, 3e18);
        spoke.set(100e8 * 1e45, 3e18);
        acct.setPaused(true);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtWhilePaused.selector, 100e8));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.withdraw, (weth, 1e18, address(acct))));
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtWhilePaused.selector, 100e8));
        _as(address(spoke), abi.encodeCall(IAaveV4Spoke.withdraw, (0, 1e18, address(acct))));
    }

    function test_v3PinsVariableRateAndNoReferral() public {
        _as(address(pool), abi.encodeCall(IAaveV3Pool.supply, (weth, 1e18, address(acct), 0)));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.borrow, (usdc, 1e6, 2, 0, address(acct))));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.repay, (usdc, 1e6, 2, address(acct))));

        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 3, bytes32(uint256(7))));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.supply, (weth, 1e18, address(acct), 7)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 2, bytes32(uint256(1))));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.borrow, (usdc, 1e6, 1, 0, address(acct))));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 3, bytes32(uint256(7))));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.borrow, (usdc, 1e6, 2, 7, address(acct))));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 2, bytes32(uint256(1))));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.repay, (usdc, 1e6, 1, address(acct))));
    }

    function test_revert_borrowPastDebtCap() public {
        pool.set(MAX_BORROW_USD + 1, 3e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtCapExceeded.selector, MAX_BORROW_USD + 1, MAX_BORROW_USD));
        _as(address(pool), abi.encodeCall(IAaveV3Pool.borrow, (usdc, 1e6, 2, 0, address(acct))));
        spoke.set((MAX_BORROW_USD + 1) * 1e45, 3e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtCapExceeded.selector, MAX_BORROW_USD + 1, MAX_BORROW_USD));
        _as(address(spoke), abi.encodeCall(IAaveV4Spoke.borrow, (7, 1e6, address(acct))));
        pool.set(MAX_BORROW_USD, 3e18);
        _as(address(pool), abi.encodeCall(IAaveV3Pool.borrow, (usdc, 1e6, 2, 0, address(acct))));
    }
}
