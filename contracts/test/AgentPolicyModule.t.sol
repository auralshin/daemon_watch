// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {SessionRules} from "../src/AgentAccount.sol";
import {AgentPolicyModule} from "../src/AgentPolicyModule.sol";
import {HealthFactorCheck} from "../src/HealthFactorCheck.sol";
import {IERC7579Module} from "../src/interfaces/IERC7579.sol";
import {IAaveV3Pool} from "../src/interfaces/IAave.sol";
import {Recorder, RejectCheck} from "./AgentAccount.t.sol";
import {MockLending} from "./AccountRules.t.sol";

/// @dev Minimal ERC-7579 account: owner-installed executors, single-call mode only.
contract Mock7579Account {
    address public immutable owner;
    mapping(address module => bool) public executors;

    error NotOwner();
    error NotExecutor();
    error UnsupportedMode();

    constructor(address owner_) {
        owner = owner_;
    }

    function installModule(uint256 moduleTypeId, address module, bytes calldata initData) external {
        if (msg.sender != owner) revert NotOwner();
        if (moduleTypeId != 2 || !IERC7579Module(module).isModuleType(2)) revert UnsupportedMode();
        executors[module] = true;
        IERC7579Module(module).onInstall(initData);
    }

    function uninstallModule(uint256, address module, bytes calldata deInitData) external {
        if (msg.sender != owner) revert NotOwner();
        executors[module] = false;
        IERC7579Module(module).onUninstall(deInitData);
    }

    function execute(address target, bytes calldata data) external returns (bytes memory) {
        if (msg.sender != owner) revert NotOwner();
        return _call(target, 0, data);
    }

    function executeFromExecutor(bytes32 mode, bytes calldata executionCalldata) external returns (bytes[] memory ret) {
        if (!executors[msg.sender]) revert NotExecutor();
        if (mode != bytes32(0)) revert UnsupportedMode();
        ret = new bytes[](1);
        ret[0] = _call(
            address(bytes20(executionCalldata[:20])),
            uint256(bytes32(executionCalldata[20:52])),
            executionCalldata[52:]
        );
    }

    function _call(address target, uint256 value, bytes calldata data) private returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

contract AgentPolicyModuleTest is Test {
    AgentPolicyModule module;
    Mock7579Account acct;
    Recorder rec;
    RejectCheck checker;
    address session = makeAddr("session");
    address attacker = makeAddr("attacker");
    address tokenA = makeAddr("tokenA");
    address tokenB = makeAddr("tokenB");

    function setUp() public {
        module = new AgentPolicyModule();
        acct = new Mock7579Account(address(this));
        rec = new Recorder();
        checker = new RejectCheck(address(acct), address(rec));
        acct.installModule(2, address(module), abi.encode(session));
        // hit(token in set, onBehalfOf pinned, amount)
        _configure(address(rec), Recorder.hit.selector, _rule(false, true, 1 << 1, 0, address(0)));
        acct.execute(address(module), abi.encodeCall(AgentPolicyModule.setAllowedValue, (address(rec), Recorder.hit.selector, _w(tokenA), true)));
        _configure(address(rec), Recorder.risky.selector, _rule(true, false, 0, 0, address(checker)));
    }

    function _rule(bool risky, bool hasSet, uint32 pinMask, uint32 exactMask, address postCheck)
        internal
        pure
        returns (SessionRules.Rule memory)
    {
        return SessionRules.Rule(true, risky, hasSet, 0, pinMask, exactMask, postCheck);
    }

    function _configure(address target, bytes4 selector, SessionRules.Rule memory r) internal {
        acct.execute(address(module), abi.encodeCall(AgentPolicyModule.setRule, (target, selector, r)));
    }

    function _w(address x) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(x)));
    }

    function _session(address target, bytes memory data) internal returns (bytes memory) {
        vm.prank(session);
        return module.execute(address(acct), target, data);
    }

    function test_isExecutorOnly() public view {
        assertTrue(module.isModuleType(2));
        assertFalse(module.isModuleType(1));
        assertFalse(module.isModuleType(4));
    }

    function test_sessionCallMatchingRule() public {
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenA, address(acct), 1)));
        assertEq(rec.calls(), 1);
    }

    function test_revert_ruleChecks() public {
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotSelf.selector, 1));
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenA, attacker, 1)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotInSet.selector, 0, _w(tokenB)));
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenB, address(acct), 1)));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(address(rec), abi.encodeCall(Recorder.other, ()));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(address(rec), hex"aabb");
    }

    function test_exactValue() public {
        _configure(address(rec), Recorder.hit.selector, _rule(false, false, 0, 1 << 2, address(0)));
        acct.execute(address(module), abi.encodeCall(AgentPolicyModule.setExactValue, (address(rec), Recorder.hit.selector, 2, bytes32(uint256(1)))));
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenB, attacker, 1)));
        vm.expectRevert(abi.encodeWithSelector(SessionRules.NotExact.selector, 2, bytes32(uint256(2))));
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenB, attacker, 2)));
    }

    function test_revert_notSessionKey() public {
        vm.prank(attacker);
        vm.expectRevert(SessionRules.NotAllowed.selector);
        module.execute(address(acct), address(rec), abi.encodeCall(Recorder.hit, (tokenA, address(acct), 1)));
    }

    function test_revert_configIsPerAccount() public {
        // Anyone may configure the module, but only for themselves.
        vm.startPrank(attacker);
        module.setSessionKey(attacker);
        module.setRule(address(rec), Recorder.other.selector, _rule(false, false, 0, 0, address(0)));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        module.execute(address(acct), address(rec), abi.encodeCall(Recorder.other, ()));
        vm.stopPrank();
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(address(rec), abi.encodeCall(Recorder.other, ()));
    }

    function test_pausedBlocksRiskIncreasingOnly() public {
        acct.execute(address(module), abi.encodeCall(AgentPolicyModule.setPaused, (true)));
        vm.expectRevert(SessionRules.AccountPaused.selector);
        _session(address(rec), abi.encodeCall(Recorder.risky, (tokenA)));
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenA, address(acct), 1)));
        assertEq(rec.calls(), 1);
    }

    function test_revert_postCheckUndoesCall() public {
        checker.setReject(true);
        vm.expectRevert(RejectCheck.Rejected.selector);
        _session(address(rec), abi.encodeCall(Recorder.risky, (tokenA)));
        assertEq(rec.calls(), 0);
    }

    function test_healthFactorCheckRunsOnModule() public {
        MockLending pool = new MockLending(false);
        HealthFactorCheck hc = new HealthFactorCheck();
        hc.set(address(acct), address(pool), HealthFactorCheck.Kind.V3, 1.6e18, 20_000e8);
        _configure(address(pool), IAaveV3Pool.withdraw.selector, _rule(false, false, 1 << 2, 0, address(hc)));
        bytes memory withdraw = abi.encodeCall(IAaveV3Pool.withdraw, (tokenA, 1, address(acct)));
        acct.execute(address(module), abi.encodeCall(AgentPolicyModule.setPaused, (true)));
        _session(address(pool), withdraw);
        pool.set(1e8, 3e18);
        vm.expectRevert(abi.encodeWithSelector(HealthFactorCheck.DebtWhilePaused.selector, 1e8));
        _session(address(pool), withdraw);
    }

    function test_revert_uninstalledModuleCannotExecute() public {
        acct.uninstallModule(2, address(module), "");
        (address key,) = module.configOf(address(acct));
        assertEq(key, address(0));
        vm.expectRevert(SessionRules.NotAllowed.selector);
        _session(address(rec), abi.encodeCall(Recorder.hit, (tokenA, address(acct), 1)));
    }

    function test_revert_accountRejectsUninstalledExecutor() public {
        // Rules alone are not enough: the account must have the module installed.
        Mock7579Account other = new Mock7579Account(address(this));
        vm.prank(address(other));
        module.onInstall(abi.encode(session));
        vm.prank(address(other));
        module.setRule(address(rec), Recorder.other.selector, _rule(false, false, 0, 0, address(0)));
        vm.prank(session);
        vm.expectRevert(Mock7579Account.NotExecutor.selector);
        module.execute(address(other), address(rec), abi.encodeCall(Recorder.other, ()));
    }
}
