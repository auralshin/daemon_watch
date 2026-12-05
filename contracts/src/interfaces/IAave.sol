// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @notice Hand-written subset of the Aave v3 Pool used by the account rules and tests.
interface IAaveV3Pool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
    function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)
        external;
    function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf)
        external
        returns (uint256);
    function setUserUseReserveAsCollateral(address asset, bool useAsCollateral) external;
    /// @return collateralBase debtBase availableBorrowsBase liquidationThreshold ltv healthFactor (8-dec USD, WAD HF)
    function getUserAccountData(address user)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256);
}

/// @notice Hand-written subset of the Aave v4 Spoke. Struct returns are all static words, so tuples decode them.
interface IAaveV4Spoke {
    function supply(uint256 reserveId, uint256 amount, address onBehalfOf) external returns (uint256, uint256);
    function withdraw(uint256 reserveId, uint256 amount, address onBehalfOf) external returns (uint256, uint256);
    function borrow(uint256 reserveId, uint256 amount, address onBehalfOf) external returns (uint256, uint256);
    function repay(uint256 reserveId, uint256 amount, address onBehalfOf) external returns (uint256, uint256);
    function setUsingAsCollateral(uint256 reserveId, bool usingAsCollateral, address onBehalfOf) external;
    /// @return riskPremium avgCollateralFactor healthFactor collateralValue debtValueRay activeCollaterals borrowCount
    function getUserAccountData(address user)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256);
    /// @return underlying hub assetId decimals collateralRisk flags dynamicConfigKey
    function getReserve(uint256 reserveId)
        external
        view
        returns (address, address, uint16, uint8, uint24, uint8, uint32);
}
