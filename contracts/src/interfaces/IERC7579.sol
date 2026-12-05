// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Hand-written subset of ERC-7579 (modular smart accounts).
interface IERC7579Module {
    function onInstall(bytes calldata data) external;
    function onUninstall(bytes calldata data) external;
    function isModuleType(uint256 moduleTypeId) external view returns (bool);
}

interface IERC7579Execution {
    /// @param mode byte 0 callType (0x00 single), byte 1 execType (0x00 revert on failure), rest unused here
    /// @param executionCalldata for a single call: abi.encodePacked(target, value, callData)
    function executeFromExecutor(bytes32 mode, bytes calldata executionCalldata)
        external
        returns (bytes[] memory returnData);
}
