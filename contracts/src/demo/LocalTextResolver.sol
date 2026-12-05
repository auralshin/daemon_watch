// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Local-only stand-in for the ENS PublicResolver text record functions (same signatures).
contract LocalTextResolver {
    address public immutable owner;
    mapping(bytes32 node => mapping(string key => string)) private _texts;

    event TextChanged(bytes32 indexed node, string indexed indexedKey, string key, string value);

    constructor() {
        owner = msg.sender;
    }

    function setText(bytes32 node, string calldata key, string calldata value) external {
        require(msg.sender == owner, "not owner");
        _texts[node][key] = value;
        emit TextChanged(node, key, key, value);
    }

    function text(bytes32 node, string calldata key) external view returns (string memory) {
        return _texts[node][key];
    }
}
