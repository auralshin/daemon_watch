// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "forge-std/interfaces/IERC20.sol";
import {AgentAccount, SessionRules} from "../src/AgentAccount.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";
import {IAaveV3Pool, IAaveV4Spoke} from "../src/interfaces/IAave.sol";
import {AccountRules} from "../script/AccountRules.sol";

/// @notice Real Aave v3 and v4 on a mainnet fork, through the deployed rule set. Skipped without MAINNET_RPC_URL.
contract AaveForkTest is Test, AccountRules {
    uint256 constant FORK_BLOCK = 26516394;
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant WBTC = 0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599;
    address constant POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address constant SPOKE = 0x94e7A5dCbE816e498b89aB752661904E2F56c485;
    uint256 constant WETH_ID = 0;
    uint256 constant USDC_ID = 7;

    AgentAccount acct;
    HealthFactorCheck hc;
    address session = makeAddr("session");
    address attacker = makeAddr("attacker");
    bool forked;

    function setUp() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url, FORK_BLOCK);
        forked = true;
        acct = new AgentAccount(address(this), session);
        hc = new HealthFactorCheck();
        _mandateRules(acct, hc, Venues(makeAddr("router"), makeAddr("liquidityRouter"), POOL, SPOKE, WETH, USDC, WBTC, WETH_ID, USDC_ID));
        deal(WETH, address(acct), 10e18);
    }

    modifier onlyFork() {
        if (!forked) vm.skip(true);
        _;
    }

    function _as(address target, bytes memory data) internal returns (bytes memory) {
        vm.prank(session);
        return acct.execute(target, 0, data);
    }

    function _expectNotSelf(uint256 arg, address target, bytes memory data) internal {
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotSelf.selector, arg));
        _as(target, data);
    }

    // ---------- Aave v3 ----------

    function _v3Supply() internal {
        _as(WETH, abi.encodeCall(IERC20.approve, (POOL, 10e18)));
        _as(POOL, abi.encodeCall(IAaveV3Pool.supply, (WETH, 10e18, address(acct), 0)));
    }

    function _v3Hf() internal view returns (uint256 hf) {
        (,,,,, hf) = IAaveV3Pool(POOL).getUserAccountData(address(acct));
    }

    /// @dev USDC raw units that bring the account to `hf`, taking USDC as $1.
    function _v3BorrowTo(uint256 hf) internal view returns (uint256) {
        (uint256 coll, uint256 debt,, uint256 lt,,) = IAaveV3Pool(POOL).getUserAccountData(address(acct));
        return (coll * lt / 1e4 * 1e18 / hf - debt) / 100;
    }

    function _v3Borrow(uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(IAaveV3Pool.borrow, (USDC, amount, 2, 0, address(acct)));
    }

    function test_v3SupplyAndBorrowWithinFloor() public onlyFork {
        _v3Supply();
        _as(POOL, abi.encodeCall(IAaveV3Pool.setUserUseReserveAsCollateral, (WETH, false)));
        _as(POOL, abi.encodeCall(IAaveV3Pool.setUserUseReserveAsCollateral, (WETH, true)));
        uint256 amount = _v3BorrowTo(2e18);
        _as(POOL, _v3Borrow(amount));
        assertEq(IERC20(USDC).balanceOf(address(acct)), amount);
        assertGe(_v3Hf(), MIN_HF);
    }

    function test_revert_v3BorrowPastFloor() public onlyFork {
        _v3Supply();
        uint256 amount = _v3BorrowTo(1.3e18);
        vm.expectPartialRevert(HealthFactorCheck.HealthFactorBelowFloor.selector);
        _as(POOL, _v3Borrow(amount));
        // Aave itself accepts it, so only the floor stopped the session key.
        acct.execute(POOL, 0, _v3Borrow(amount));
        assertLt(_v3Hf(), MIN_HF);
        assertGt(_v3Hf(), 1e18);
    }

    function test_revert_v3WithdrawPastFloor() public onlyFork {
        _v3Supply();
        _as(POOL, _v3Borrow(_v3BorrowTo(2e18)));
        vm.expectPartialRevert(HealthFactorCheck.HealthFactorBelowFloor.selector);
        _as(POOL, abi.encodeCall(IAaveV3Pool.withdraw, (WETH, 3.5e18, address(acct))));
    }

    function test_revert_v3DestinationsPinned() public onlyFork {
        _v3Supply();
        _as(POOL, _v3Borrow(_v3BorrowTo(2e18)));
        _expectNotSelf(2, POOL, abi.encodeCall(IAaveV3Pool.supply, (WETH, 1, attacker, 0)));
        _expectNotSelf(2, POOL, abi.encodeCall(IAaveV3Pool.withdraw, (WETH, 1, attacker)));
        _expectNotSelf(4, POOL, abi.encodeCall(IAaveV3Pool.borrow, (USDC, 1e6, 2, 0, attacker)));
        _expectNotSelf(3, POOL, abi.encodeCall(IAaveV3Pool.repay, (USDC, 1e6, 2, attacker)));
    }

    function test_revert_v3ScopeAndUnconfigured() public onlyFork {
        _v3Supply();
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotInSet.selector, 0, _word(WETH)));
        _as(POOL, abi.encodeCall(IAaveV3Pool.borrow, (WETH, 1e18, 2, 0, address(acct))));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotInSet.selector, 0, _word(attacker)));
        _as(USDC, abi.encodeCall(IERC20.approve, (attacker, 1e6)));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _as(POOL, abi.encodeWithSignature("setUserEMode(uint8)", uint8(1)));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _as(USDC, abi.encodeCall(IERC20.transfer, (attacker, 1)));
    }

    function test_v3PausedBlocksBorrowAllowsRepay() public onlyFork {
        _v3Supply();
        uint256 amount = _v3BorrowTo(2e18);
        _as(POOL, _v3Borrow(amount));
        acct.setPaused(true);

        vm.expectRevert(SessionRules.AccountPaused.selector);
        _as(POOL, _v3Borrow(1e6));

        uint256 hfBefore = _v3Hf();
        _as(USDC, abi.encodeCall(IERC20.approve, (POOL, amount / 2)));
        _as(POOL, abi.encodeCall(IAaveV3Pool.repay, (USDC, amount / 2, 2, address(acct))));
        assertGt(_v3Hf(), hfBefore);
    }

    function test_v3PinsVariableRateAndNoReferral() public onlyFork {
        _as(WETH, abi.encodeCall(IERC20.approve, (POOL, 10e18)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 3, bytes32(uint256(1))));
        _as(POOL, abi.encodeCall(IAaveV3Pool.supply, (WETH, 10e18, address(acct), 1)));
        _as(POOL, abi.encodeCall(IAaveV3Pool.supply, (WETH, 10e18, address(acct), 0)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 2, bytes32(uint256(1))));
        _as(POOL, abi.encodeCall(IAaveV3Pool.borrow, (USDC, 1e6, 1, 0, address(acct))));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 3, bytes32(uint256(1))));
        _as(POOL, abi.encodeCall(IAaveV3Pool.borrow, (USDC, 1e6, 2, 1, address(acct))));
    }

    function test_v3PausedWithdrawNeedsNoDebt() public onlyFork {
        _v3Supply();
        acct.setPaused(true);
        _as(POOL, abi.encodeCall(IAaveV3Pool.withdraw, (WETH, 1e18, address(acct))));
        assertEq(IERC20(WETH).balanceOf(address(acct)), 1e18);

        acct.setPaused(false);
        _as(POOL, _v3Borrow(1000e6));
        acct.setPaused(true);
        vm.expectPartialRevert(HealthFactorCheck.DebtWhilePaused.selector);
        _as(POOL, abi.encodeCall(IAaveV3Pool.withdraw, (WETH, 1e18, address(acct))));
    }

    function test_revert_v3DebtCap() public onlyFork {
        hc.set(address(acct), POOL, HealthFactorCheck.Kind.V3, MIN_HF, 1000e8);
        _v3Supply();
        vm.expectPartialRevert(HealthFactorCheck.DebtCapExceeded.selector);
        _as(POOL, _v3Borrow(1001e6));
        _as(POOL, _v3Borrow(990e6));
        assertGt(_v3Hf(), MIN_HF);
    }

    // ---------- Aave v4 ----------

    function _v4Supply() internal {
        _as(WETH, abi.encodeCall(IERC20.approve, (SPOKE, 10e18)));
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.supply, (WETH_ID, 10e18, address(acct))));
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.setUsingAsCollateral, (WETH_ID, true, address(acct))));
    }

    function _v4Hf() internal view returns (uint256 hf) {
        (,, hf,,,,) = IAaveV4Spoke(SPOKE).getUserAccountData(address(acct));
    }

    /// @dev Values are 1e26 per USD and debt is RAY-scaled; USDC taken as $1.
    function _v4BorrowTo(uint256 hf) internal view returns (uint256) {
        (, uint256 cf,, uint256 coll, uint256 debtRay,,) = IAaveV4Spoke(SPOKE).getUserAccountData(address(acct));
        return (coll * cf / hf - debtRay / 1e27) / 1e20;
    }

    function _v4Borrow(uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(IAaveV4Spoke.borrow, (USDC_ID, amount, address(acct)));
    }

    function test_v4SupplyCollateralBorrowWithinFloor() public onlyFork {
        _v4Supply();
        uint256 amount = _v4BorrowTo(2e18);
        _as(SPOKE, _v4Borrow(amount));
        assertEq(IERC20(USDC).balanceOf(address(acct)), amount);
        assertGe(_v4Hf(), MIN_HF);

        uint256 hfBefore = _v4Hf();
        _as(USDC, abi.encodeCall(IERC20.approve, (SPOKE, amount / 2)));
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.repay, (USDC_ID, amount / 2, address(acct))));
        assertGt(_v4Hf(), hfBefore);
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.withdraw, (WETH_ID, 0.5e18, address(acct))));
        assertEq(IERC20(WETH).balanceOf(address(acct)), 0.5e18);
        assertGe(_v4Hf(), MIN_HF);
    }

    function test_revert_v4WithdrawPastFloor() public onlyFork {
        _v4Supply();
        _as(SPOKE, _v4Borrow(_v4BorrowTo(2e18)));
        vm.expectPartialRevert(HealthFactorCheck.HealthFactorBelowFloor.selector);
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.withdraw, (WETH_ID, 3.5e18, address(acct))));
    }

    function test_revert_v4BorrowPastFloor() public onlyFork {
        _v4Supply();
        uint256 amount = _v4BorrowTo(1.3e18);
        vm.expectPartialRevert(HealthFactorCheck.HealthFactorBelowFloor.selector);
        _as(SPOKE, _v4Borrow(amount));
        acct.execute(SPOKE, 0, _v4Borrow(amount));
        assertLt(_v4Hf(), MIN_HF);
        assertGt(_v4Hf(), 1e18);
    }

    function test_revert_v4DebtCap() public onlyFork {
        hc.set(address(acct), SPOKE, HealthFactorCheck.Kind.V4, MIN_HF, 1000e8);
        _v4Supply();
        vm.expectPartialRevert(HealthFactorCheck.DebtCapExceeded.selector);
        _as(SPOKE, _v4Borrow(1001e6));
        _as(SPOKE, _v4Borrow(990e6));
        assertGt(_v4Hf(), MIN_HF);
    }

    function test_v4PausedWithdrawNeedsNoDebt() public onlyFork {
        _v4Supply();
        acct.setPaused(true);
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.withdraw, (WETH_ID, 1e18, address(acct))));
        assertEq(IERC20(WETH).balanceOf(address(acct)), 1e18);

        acct.setPaused(false);
        _as(SPOKE, _v4Borrow(1000e6));
        acct.setPaused(true);
        vm.expectPartialRevert(HealthFactorCheck.DebtWhilePaused.selector);
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.withdraw, (WETH_ID, 1e18, address(acct))));
    }

    function test_revert_v4DestinationsPinnedAndDenied() public onlyFork {
        _v4Supply();
        _expectNotSelf(2, SPOKE, abi.encodeCall(IAaveV4Spoke.supply, (WETH_ID, 1, attacker)));
        _expectNotSelf(2, SPOKE, abi.encodeCall(IAaveV4Spoke.withdraw, (WETH_ID, 1, attacker)));
        _expectNotSelf(2, SPOKE, abi.encodeCall(IAaveV4Spoke.borrow, (USDC_ID, 1e6, attacker)));
        _expectNotSelf(2, SPOKE, abi.encodeCall(IAaveV4Spoke.repay, (USDC_ID, 1e6, attacker)));
        _expectNotSelf(2, SPOKE, abi.encodeCall(IAaveV4Spoke.setUsingAsCollateral, (WETH_ID, false, attacker)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotInSet.selector, 0, bytes32(WETH_ID)));
        _as(SPOKE, abi.encodeCall(IAaveV4Spoke.borrow, (WETH_ID, 1e18, address(acct))));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _as(SPOKE, abi.encodeWithSignature("multicall(bytes[])", new bytes[](0)));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _as(SPOKE, abi.encodeWithSignature("setUserPositionManager(address,bool)", attacker, true));
    }
}
