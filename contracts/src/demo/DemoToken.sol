// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "solmate/src/tokens/ERC20.sol";

/// @notice Testnet token with owner-only minting.
contract DemoToken is ERC20 {
    address public immutable owner;

    constructor(string memory name, string memory symbol, uint8 decimals_) ERC20(name, symbol, decimals_) {
        owner = msg.sender;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == owner, "not owner");
        _mint(to, amount);
    }
}
