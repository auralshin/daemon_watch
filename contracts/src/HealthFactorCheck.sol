// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPostCheck} from "./AgentAccount.sol";
import {IAaveV3Pool} from "./interfaces/IAave.sol";

/// @notice Post-check on an account's Aave position: with debt, the call must leave the health factor at or above an
/// owner-set floor and total debt at or below a USD cap, and the account must not be paused. A debt-free account passes.
/// @dev v3 Pool and v4 Spoke share the getUserAccountData selector with different layouts, so the kind is pinned per target.
contract HealthFactorCheck is IPostCheck {
    enum Kind {
        None,
        V3,
        V4
    }

    struct Config {
        Kind kind;
        uint256 minHf; // WAD
        uint256 maxDebtUsd; // 8 decimals
    }

    address public immutable owner;
    mapping(address account => mapping(address target => Config)) public configOf;

    event ConfigSet(address indexed account, address indexed target, Kind kind, uint256 minHf, uint256 maxDebtUsd);

    error NotOwner();
    error NotConfigured(address account, address target);
    error BadAccountData(address target);
    error HealthFactorBelowFloor(uint256 hf, uint256 min);
    error DebtCapExceeded(uint256 debtUsd, uint256 maxDebtUsd);
    error DebtWhilePaused(uint256 debtUsd);

    constructor() {
        owner = msg.sender;
    }

    function set(address account, address target, Kind kind, uint256 minHf, uint256 maxDebtUsd) external {
        if (msg.sender != owner) revert NotOwner();
        configOf[account][target] = Config(kind, minHf, maxDebtUsd);
        emit ConfigSet(account, target, kind, minHf, maxDebtUsd);
    }

    function check(address account, address target, bool paused) external view {
        Config memory c = configOf[account][target];
        (uint256 debtUsd, uint256 hf) = healthOf(c.kind, account, target);
        if (debtUsd == 0) return;
        // Paused, only a debt-free account may withdraw: the kill switch blocks every risk increase.
        if (paused) revert DebtWhilePaused(debtUsd);
        if (hf < c.minHf) revert HealthFactorBelowFloor(hf, c.minHf);
        if (debtUsd > c.maxDebtUsd) revert DebtCapExceeded(debtUsd, c.maxDebtUsd);
    }

    /// @return debtUsd total debt in 8-decimal USD, rounded up (zero means no debt), and the WAD health factor
    function healthOf(Kind kind, address account, address target) public view returns (uint256 debtUsd, uint256 hf) {
        if (kind == Kind.None) revert NotConfigured(account, target);
        (bool ok, bytes memory ret) = target.staticcall(abi.encodeCall(IAaveV3Pool.getUserAccountData, (account)));
        // Exact length catches a kind pointed at the wrong venue: decoding alone ignores extra words.
        uint256 words = kind == Kind.V3 ? 6 : 7;
        if (!ok || ret.length != words * 32) revert BadAccountData(target);
        if (kind == Kind.V3) {
            // v3 base currency is USD with 8 decimals on Ethereum mainnet.
            (, debtUsd,,,, hf) = abi.decode(ret, (uint256, uint256, uint256, uint256, uint256, uint256));
        } else {
            uint256 debtRay;
            (,, hf,, debtRay,,) = abi.decode(ret, (uint256, uint256, uint256, uint256, uint256, uint256, uint256));
            // v4 values are 1e26 per USD and debt is RAY-scaled: 1e45 per 8-decimal USD unit.
            debtUsd = (debtRay + 1e45 - 1) / 1e45;
        }
    }
}
