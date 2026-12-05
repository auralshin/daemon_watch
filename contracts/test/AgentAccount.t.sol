// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {AgentAccount, IPostCheck, SessionRules} from "../src/AgentAccount.sol";

contract Recorder {
    uint256 public calls;

    function hit(address, address, uint256) external {
        calls++;
    }

    function risky(address) external {
        calls++;
    }

    function other() external {
        calls++;
    }
}

contract RejectCheck is IPostCheck {
    address public immutable account;
    address public immutable target;
    bool public reject;

    error Rejected();
    error WrongArgs();

    constructor(address account_, address target_) {
        (account, target) = (account_, target_);
    }

    function setReject(bool r) external {
        reject = r;
    }

    function check(address account_, address target_, bool) external view {
        if (account_ != account || target_ != target) revert WrongArgs();
        if (reject) revert Rejected();
    }
}

contract AgentAccountTest is Test {
    AgentAccount acct;
    Recorder rec;
    RejectCheck checker;
    address session = makeAddr("session");
    address attacker = makeAddr("attacker");
    address tokenA = makeAddr("tokenA");
    address tokenB = makeAddr("tokenB");

    function setUp() public {
        acct = new AgentAccount(address(this), session);
        rec = new Recorder();
        checker = new RejectCheck(address(acct), address(rec));
        // hit(token in set, onBehalfOf pinned, amount)
        acct.setRule(address(rec), Recorder.hit.selector, _rule(false, true, 0, 1 << 1, address(0)));
        acct.setAllowedValue(address(rec), Recorder.hit.selector, _w(tokenA), true);
        acct.setRule(address(rec), Recorder.risky.selector, _rule(true, false, 0, 0, address(checker)));
    }

    function _rule(bool riskIncreasing, bool hasSet, uint8 setArg, uint32 mask, address postCheck)
        internal
        pure
        returns (SessionRules.Rule memory)
    {
        return SessionRules.Rule(true, riskIncreasing, hasSet, setArg, mask, 0, postCheck);
    }

    function _w(address x) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(x)));
    }

    function _hit(address token, address onBehalfOf) internal view returns (bytes memory) {
        return abi.encodeCall(Recorder.hit, (token, onBehalfOf, 1));
    }

    function _session(bytes memory data) internal {
        vm.prank(session);
        acct.execute(address(rec), 0, data);
    }

    // ---------- rule matching ----------

    function test_sessionCallMatchingRule() public {
        _session(_hit(tokenA, address(acct)));
        assertEq(rec.calls(), 1);
    }

    function test_revert_pinSelf() public {
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotSelf.selector, 1));
        _session(_hit(tokenA, attacker));
    }

    function test_revert_pinSelfDirtyUpperBits() public {
        bytes memory data =
            abi.encodeWithSelector(Recorder.hit.selector, tokenA, uint256(uint160(address(acct))) | (1 << 200), 1);
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotSelf.selector, 1));
        _session(data);
    }

    function test_revert_notInSet() public {
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotInSet.selector, 0, _w(tokenB)));
        _session(_hit(tokenB, address(acct)));
    }

    function test_revert_valueRemovedFromSet() public {
        acct.setAllowedValue(address(rec), Recorder.hit.selector, _w(tokenA), false);
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotInSet.selector, 0, _w(tokenA)));
        _session(_hit(tokenA, address(acct)));
    }

    function test_revert_shortCalldata() public {
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(abi.encodeWithSelector(Recorder.hit.selector, tokenA));
    }

    function test_revert_unconfiguredSelector() public {
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(abi.encodeCall(Recorder.other, ()));
    }

    function test_revert_ruleIsPerTarget() public {
        Recorder rec2 = new Recorder();
        vm.prank(session);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.execute(address(rec2), 0, _hit(tokenA, address(acct)));
    }

    function test_revert_valueNonZero() public {
        vm.deal(address(acct), 1 ether);
        vm.prank(session);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.execute(address(rec), 1, _hit(tokenA, address(acct)));
    }

    function test_revert_notSessionKey() public {
        vm.prank(attacker);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.execute(address(rec), 0, _hit(tokenA, address(acct)));
    }

    function test_revert_ruleDisabled() public {
        SessionRules.Rule memory r = _rule(false, true, 0, 1 << 1, address(0));
        r.allowed = false;
        acct.setRule(address(rec), Recorder.hit.selector, r);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(_hit(tokenA, address(acct)));
    }

    function test_exactValue() public {
        SessionRules.Rule memory r = _rule(false, false, 0, 0, address(0));
        r.exactMask = 1 << 2;
        acct.setRule(address(rec), Recorder.hit.selector, r);
        acct.setExactValue(address(rec), Recorder.hit.selector, 2, bytes32(uint256(1)));
        _session(abi.encodeCall(Recorder.hit, (tokenB, attacker, 1)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 2, bytes32(uint256(2))));
        _session(abi.encodeCall(Recorder.hit, (tokenB, attacker, 2)));
        assertEq(rec.calls(), 1);
    }

    // ---------- pause ----------

    function test_pausedBlocksRiskIncreasingOnly() public {
        acct.setPaused(true);
        vm.expectRevert(SessionRules.AccountPaused.selector);
        _session(abi.encodeCall(Recorder.risky, (tokenA)));
        _session(_hit(tokenA, address(acct)));
        assertEq(rec.calls(), 1);
    }

    function test_unpauseReopensRiskIncreasing() public {
        acct.setPaused(true);
        acct.setPaused(false);
        _session(abi.encodeCall(Recorder.risky, (tokenA)));
        assertEq(rec.calls(), 1);
    }

    // ---------- post-check ----------

    function test_postCheckPassesWithAccountAndTarget() public {
        _session(abi.encodeCall(Recorder.risky, (tokenA)));
        assertEq(rec.calls(), 1);
    }

    function test_revert_postCheckUndoesCall() public {
        checker.setReject(true);
        vm.expectRevert(RejectCheck.Rejected.selector);
        _session(abi.encodeCall(Recorder.risky, (tokenA)));
        assertEq(rec.calls(), 0);
    }

    // ---------- owner ----------

    function test_ownerBypassesRulesPauseAndPostCheck() public {
        acct.setPaused(true);
        checker.setReject(true);
        acct.execute(address(rec), 0, abi.encodeCall(Recorder.other, ()));
        acct.execute(address(rec), 0, _hit(tokenB, attacker));
        acct.execute(address(rec), 0, abi.encodeCall(Recorder.risky, (tokenA)));
        assertEq(rec.calls(), 3);
    }

    function test_revert_configIsOwnerOnly() public {
        vm.startPrank(session);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.setRule(address(rec), Recorder.other.selector, _rule(false, false, 0, 0, address(0)));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.setAllowedValue(address(rec), Recorder.hit.selector, _w(tokenB), true);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.setPaused(false);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.setSessionKey(attacker);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        acct.setExactValue(address(rec), Recorder.hit.selector, 2, bytes32(0));
        vm.stopPrank();
    }

    function test_setRuleEmits() public {
        SessionRules.Rule memory r = _rule(true, false, 0, 1 << 3, address(0));
        vm.expectEmit(address(acct));
        emit AgentAccount.RuleSet(address(rec), Recorder.other.selector, r);
        acct.setRule(address(rec), Recorder.other.selector, r);
    }
}
