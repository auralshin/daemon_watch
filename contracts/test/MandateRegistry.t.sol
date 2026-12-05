// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {MandateRegistry, IPriceFeed} from "../src/MandateRegistry.sol";
import {DemoToken} from "../src/demo/DemoToken.sol";

contract MockFeed {
    uint8 public decimals;
    int256 public answer;
    uint256 public updatedAt;

    constructor(uint8 decimals_, int256 answer_) {
        (decimals, answer, updatedAt) = (decimals_, answer_, block.timestamp);
    }

    function setUpdatedAt(uint256 t) external {
        updatedAt = t;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

contract MandateRegistryTest is Test {
    event MaxOracleAgeSet(uint256 age);

    // Anvil key #0: the vector below is viem signTypedData of harness/src/core/mandate.ts mandateTypedData's message
    // (mandateHash keccak256("mandate"), version 9, expires 2033-05-18T03:33:20Z) with the domain
    // { name: "Mandate", version: "1", chainId: 31337, verifyingContract: KAT_REGISTRY }.
    uint256 constant OWNER_PK = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address constant KAT_REGISTRY = 0x5FbDB2315678afecb367f032d93F642f64180aa3;
    address constant KAT_ACCOUNT = 0x1111111111111111111111111111111111111111;
    uint64 constant KAT_VERSION = 9;
    uint64 constant KAT_EXPIRES = 2_000_000_000;
    bytes32 constant KAT_DIGEST = 0xe41620c11e8abad5e6cf23b50ab9fb9d9a71775938ae817f727e6c4aaf6f7521;
    bytes constant KAT_SIG =
        hex"6c916dc0f7d40a96a392649f9c10dbf962506a8f9810d53f805ada7c654b5f1750f934d8f11f03867522d16c120de6a9a6c259c5803631f5751974a3b77dad591c";

    MandateRegistry reg;
    DemoToken token;
    MockFeed feed;
    address agent = makeAddr("agent");
    address hook = makeAddr("hook");
    address alice = makeAddr("alice");

    function setUp() public {
        vm.warp(1_800_000_000);
        reg = new MandateRegistry(1 hours);
        token = new DemoToken("T", "T", 6);
        feed = new MockFeed(8, 2e8);
        reg.setFeed(address(token), IPriceFeed(address(feed)));
        reg.setHook(hook);
        reg.setMandate(agent, _mandate(5000e8, 10_000e8));
    }

    function _mandate(uint256 maxTrade, uint256 maxDaily) internal pure returns (MandateRegistry.Mandate memory) {
        return MandateRegistry.Mandate(true, false, 1, maxTrade, 50, 30, keccak256("m"), maxDaily);
    }

    // ---------- usdValue ----------

    function test_usdValue() public view {
        assertEq(reg.usdValue(address(token), 3e6), 6e8);
    }

    function test_revert_usdValueFutureUpdatedAt() public {
        feed.setUpdatedAt(block.timestamp + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                bytes4(keccak256("OracleFromFuture(address,uint256)")), address(token), block.timestamp + 1
            )
        );
        reg.usdValue(address(token), 1e6);
    }

    function test_usdValueDecimalsBelowEight() public {
        // 2-decimal token, 4-decimal feed at $2: 3.00 tokens are $6.
        DemoToken t = new DemoToken("L", "L", 2);
        reg.setFeed(address(t), IPriceFeed(address(new MockFeed(4, 2e4))));
        assertEq(reg.usdValue(address(t), 300), 6e8);
    }

    function test_setMaxOracleAgeEmits() public {
        vm.expectEmit(address(reg));
        emit MaxOracleAgeSet(7);
        reg.setMaxOracleAge(7);
    }

    // ---------- ownership ----------

    function test_twoStepOwnership() public {
        reg.transferOwnership(alice);
        assertEq(reg.owner(), address(this));
        assertEq(reg.pendingOwner(), alice);
        vm.prank(alice);
        reg.acceptOwnership();
        assertEq(reg.owner(), alice);
        assertEq(reg.pendingOwner(), address(0));
        vm.expectRevert(MandateRegistry.NotOwner.selector);
        reg.setGlobalPaused(true);
    }

    function test_revert_transferOwnershipToZero() public {
        vm.expectRevert(MandateRegistry.ZeroAddress.selector);
        reg.transferOwnership(address(0));
    }

    function test_revert_acceptByOther() public {
        reg.transferOwnership(alice);
        vm.prank(makeAddr("mallory"));
        vm.expectRevert(MandateRegistry.NotPendingOwner.selector);
        reg.acceptOwnership();
    }

    function test_revert_transferOwnershipOnlyOwner() public {
        vm.prank(alice);
        vm.expectRevert(MandateRegistry.NotOwner.selector);
        reg.transferOwnership(alice);
    }

    // ---------- daily spend cap ----------

    function test_recordSpendAccumulatesAndCaps() public {
        vm.startPrank(hook);
        reg.recordSpend(agent, 6000e8);
        reg.recordSpend(agent, 4000e8);
        assertEq(reg.spentToday(agent), 10_000e8);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.DailyCapExceeded.selector, agent, 10_000e8 + 1, 10_000e8));
        reg.recordSpend(agent, 1);
        vm.stopPrank();
    }

    function test_spendResetsNextEpoch() public {
        vm.prank(hook);
        reg.recordSpend(agent, 10_000e8);
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        assertEq(reg.spentToday(agent), 0);
        vm.prank(hook);
        reg.recordSpend(agent, 10_000e8);
    }

    function test_revert_zeroCapBlocksSpend() public {
        reg.setMandate(agent, _mandate(5000e8, 0));
        vm.prank(hook);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.DailyCapExceeded.selector, agent, 1, 0));
        reg.recordSpend(agent, 1);
    }

    function test_revert_onlyHookRecords() public {
        vm.expectRevert(MandateRegistry.NotHook.selector);
        reg.recordSpend(agent, 1);
        vm.prank(agent);
        vm.expectRevert(MandateRegistry.NotHook.selector);
        reg.recordSpend(agent, 1);
    }

    // ---------- timelock ----------

    function test_noDelayAppliesWideningAtOnce() public {
        reg.setMandate(agent, _mandate(9000e8, 10_000e8));
        assertEq(reg.mandateOf(agent).maxTradeUsd, 9000e8);
    }

    function test_revert_wideningNeedsTimelock() public {
        reg.setDelay(2 days);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setMandate(agent, _mandate(9000e8, 10_000e8));
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setMandate(agent, _mandate(5000e8, 20_000e8));
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setPair(agent, address(1), address(2), true);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setPool(bytes32(uint256(1)), true);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setRouter(alice, true);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setLiquidityRouter(alice, true);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setFeed(address(token), IPriceFeed(address(feed)));
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setMaxOracleAge(2 hours);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setDelay(1 days);
    }

    function test_pauseAndTighteningAreInstant() public {
        reg.setDelay(2 days);
        reg.setPaused(agent, true);
        reg.setGlobalPaused(true);
        reg.setMandate(agent, MandateRegistry.Mandate(true, true, 2, 1000e8, 10, 10, keccak256("m2"), 5000e8));
        reg.setFeed(address(token), IPriceFeed(address(0)));
        reg.setMaxOracleAge(30 minutes);
        reg.setDelay(3 days);
        reg.setHook(alice);
        MandateRegistry.Mandate memory m = reg.mandateOf(agent);
        assertTrue(m.paused);
        assertEq(m.maxTradeUsd, 1000e8);
        assertEq(m.mandateHash, keccak256("m2"));
    }

    function test_revert_unpauseNeedsTimelock() public {
        reg.setPaused(agent, true);
        reg.setGlobalPaused(true);
        reg.setDelay(2 days);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setPaused(agent, false);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setGlobalPaused(false);
        MandateRegistry.Mandate memory m = _mandate(5000e8, 10_000e8);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        reg.setMandate(agent, m);
    }

    function test_queueThenExecuteAfterDelay() public {
        reg.setDelay(2 days);
        bytes memory call = abi.encodeCall(MandateRegistry.setMandate, (agent, _mandate(9000e8, 10_000e8)));
        bytes32 id = reg.queue(call);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.TooEarly.selector, id, block.timestamp + 2 days));
        reg.execute(call);
        vm.warp(block.timestamp + 2 days);
        reg.execute(call);
        assertEq(reg.mandateOf(agent).maxTradeUsd, 9000e8);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.NotQueued.selector, id));
        reg.execute(call);
    }

    function test_raisingDelayHoldsQueuedChanges() public {
        reg.setDelay(1 days);
        bytes memory call = abi.encodeCall(MandateRegistry.setRouter, (alice, true));
        bytes32 id = reg.queue(call);
        reg.setDelay(3 days);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.TooEarly.selector, id, block.timestamp + 2 days));
        reg.execute(call);
    }

    function test_revert_cancelledCannotExecute() public {
        reg.setDelay(1 days);
        bytes memory call = abi.encodeCall(MandateRegistry.setRouter, (alice, true));
        bytes32 id = reg.queue(call);
        reg.cancel(id);
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.NotQueued.selector, id));
        reg.execute(call);
    }

    function _queuedRaiseThenSignedV5() internal returns (MandateRegistry r, address o, bytes memory raise) {
        o = vm.addr(OWNER_PK);
        r = _ownedByKatKey();
        vm.startPrank(o);
        r.setMandate(agent, MandateRegistry.Mandate(true, false, 1, 1000e8, 50, 30, keccak256("v1"), 10_000e8));
        r.setDelay(1 days);
        raise = abi.encodeCall(
            MandateRegistry.setMandate,
            (agent, MandateRegistry.Mandate(true, false, 2, 2000e8, 50, 30, keccak256("v2"), 10_000e8))
        );
        r.queue(raise);
        vm.stopPrank();
        vm.warp(block.timestamp + 30 days);
        uint64 exp = uint64(block.timestamp + 7 days);
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(OWNER_PK, r.mandateDigest(agent, keccak256("v5"), 5, exp));
        r.setMandateSigned(agent, keccak256("v5"), 5, exp, abi.encodePacked(rr, s, v));
    }

    function test_revert_staleQueuedCallCannotUndoPause() public {
        (MandateRegistry r, address o, bytes memory raise) = _queuedRaiseThenSignedV5();
        vm.startPrank(o);
        r.setPaused(agent, true);
        vm.expectRevert(MandateRegistry.NeedsTimelock.selector);
        r.setPaused(agent, false);
        vm.expectPartialRevert(MandateRegistry.NotQueued.selector);
        r.execute(raise);
        vm.stopPrank();
        MandateRegistry.Mandate memory m = r.mandateOf(agent);
        assertTrue(m.paused);
        assertEq(m.policyVersion, 5);
        assertEq(m.mandateHash, keccak256("v5"));
    }

    function test_revert_setMandateCannotLowerVersion() public {
        (MandateRegistry r, address o, bytes memory raise) = _queuedRaiseThenSignedV5();
        vm.startPrank(o);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.StaleVersion.selector, 2, 5));
        r.execute(raise);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.StaleVersion.selector, 1, 5));
        r.setMandate(agent, MandateRegistry.Mandate(true, false, 1, 1000e8, 50, 30, keccak256("v1"), 10_000e8));
        vm.stopPrank();
        assertEq(r.mandateOf(agent).mandateHash, keccak256("v5"));
    }

    function test_revert_everyPausePathVoidsQueue() public {
        reg.setDelay(1 days);
        bytes memory noDelay = abi.encodeCall(MandateRegistry.setDelay, (0));
        bytes[3] memory pauses = [
            abi.encodeCall(MandateRegistry.setPaused, (agent, true)),
            abi.encodeCall(MandateRegistry.setGlobalPaused, (true)),
            abi.encodeCall(
                MandateRegistry.setMandate,
                (agent, MandateRegistry.Mandate(true, true, 1, 5000e8, 50, 30, keccak256("m"), 10_000e8))
            )
        ];
        for (uint256 i; i < pauses.length; i++) {
            reg.queue(noDelay);
            vm.warp(block.timestamp + 1 days);
            (bool ok,) = address(reg).call(pauses[i]);
            assertTrue(ok);
            vm.expectPartialRevert(MandateRegistry.NotQueued.selector);
            reg.execute(noDelay);
        }
        assertEq(reg.delay(), 1 days);
    }

    function test_unpauseQueuedAfterPauseExecutes() public {
        reg.setDelay(1 days);
        reg.setPaused(agent, true);
        bytes memory unpause = abi.encodeCall(MandateRegistry.setPaused, (agent, false));
        reg.queue(unpause);
        vm.warp(block.timestamp + 1 days);
        reg.execute(unpause);
        assertFalse(reg.mandateOf(agent).paused);
    }

    function test_revert_timelockIsOwnerOnly() public {
        bytes memory call = abi.encodeCall(MandateRegistry.setRouter, (alice, true));
        vm.startPrank(alice);
        vm.expectRevert(MandateRegistry.NotOwner.selector);
        reg.queue(call);
        vm.expectRevert(MandateRegistry.NotOwner.selector);
        reg.execute(call);
        vm.stopPrank();
    }

    // ---------- EIP-712 signed mandate ----------

    function _ownedByKatKey() internal returns (MandateRegistry r) {
        // A fixed address, not key #0's CREATE: under --fork-url that key has a mainnet nonce and code.
        deployCodeTo("MandateRegistry.sol:MandateRegistry", abi.encode(uint256(1 hours)), KAT_REGISTRY);
        r = MandateRegistry(KAT_REGISTRY);
        r.transferOwnership(vm.addr(OWNER_PK));
        vm.prank(vm.addr(OWNER_PK));
        r.acceptOwnership();
    }

    function test_mandateDigestMatchesHarness() public {
        vm.chainId(31337);
        assertEq(
            _ownedByKatKey().mandateDigest(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES), KAT_DIGEST
        );
    }

    function test_signedMandateFromHarnessApplies() public {
        vm.chainId(31337);
        MandateRegistry r = _ownedByKatKey();
        vm.prank(alice); // anyone may submit
        r.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
        MandateRegistry.Mandate memory m = r.mandateOf(KAT_ACCOUNT);
        assertEq(m.policyVersion, KAT_VERSION);
        assertEq(m.mandateHash, keccak256("mandate"));
        assertFalse(m.active);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.StaleVersion.selector, KAT_VERSION, KAT_VERSION));
        r.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
    }

    function test_revert_signedMandateOtherChain() public {
        vm.chainId(1);
        MandateRegistry r = _ownedByKatKey();
        vm.expectRevert(MandateRegistry.BadSignature.selector);
        r.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
    }

    function test_revert_signedMandateOtherRegistry() public {
        vm.chainId(31337);
        MandateRegistry r = _ownedByKatKey();
        vm.prank(vm.addr(OWNER_PK));
        MandateRegistry other = new MandateRegistry(1 hours);
        r.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
        vm.expectRevert(MandateRegistry.BadSignature.selector);
        other.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
    }

    function test_revert_signedMandateNotOwner() public {
        vm.chainId(31337);
        vm.expectRevert(MandateRegistry.BadSignature.selector);
        reg.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
    }

    function test_revert_signedMandateTampered() public {
        vm.chainId(31337);
        MandateRegistry r = _ownedByKatKey();
        vm.expectRevert(MandateRegistry.BadSignature.selector);
        r.setMandateSigned(KAT_ACCOUNT, keccak256("other"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
        vm.expectRevert(MandateRegistry.BadSignature.selector);
        r.setMandateSigned(alice, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
    }

    function test_revert_signedMandateHighS() public {
        vm.chainId(31337);
        MandateRegistry r = _ownedByKatKey();
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(OWNER_PK, KAT_DIGEST);
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory twin = abi.encodePacked(rr, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(MandateRegistry.BadSignature.selector);
        r.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, twin);
    }

    function test_revert_signedMandateExpired() public {
        vm.chainId(31337);
        MandateRegistry r = _ownedByKatKey();
        vm.warp(KAT_EXPIRES);
        vm.expectRevert(abi.encodeWithSelector(MandateRegistry.SignatureExpired.selector, KAT_EXPIRES));
        r.setMandateSigned(KAT_ACCOUNT, keccak256("mandate"), KAT_VERSION, KAT_EXPIRES, KAT_SIG);
    }
}
