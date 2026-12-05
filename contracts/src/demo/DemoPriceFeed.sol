// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Chainlink AggregatorV3-compatible feed the demo operator controls.
/// @dev Demo pools have no arbitrageurs, so a live feed would drift away from pool price and block every swap.
contract DemoPriceFeed {
    address public immutable owner;
    uint8 public constant decimals = 8;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public roundId;

    event PriceSet(int256 answer, uint256 updatedAt);

    constructor(int256 answer_) {
        owner = msg.sender;
        _set(answer_);
    }

    function setPrice(int256 answer_) external {
        require(msg.sender == owner, "not owner");
        _set(answer_);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, roundId);
    }

    function _set(int256 answer_) private {
        answer = answer_;
        updatedAt = block.timestamp;
        roundId++;
        emit PriceSet(answer_, block.timestamp);
    }
}
