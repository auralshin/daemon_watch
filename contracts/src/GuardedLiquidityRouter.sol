// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";

/// @notice The only liquidity router the guard hook accepts. Each caller has its own position (salt = caller), and
/// every token in or out moves between the PoolManager and the caller, so one agent cannot touch another's liquidity.
contract GuardedLiquidityRouter is IUnlockCallback {
    using SafeTransferLib for ERC20;
    using PoolIdLibrary for PoolKey;

    IPoolManager public immutable poolManager;
    address public immutable hook;

    error NotPoolManager();
    error WrongHook(address hooks);
    error DeadlinePassed();
    error TooMuchPaid(uint256 amount, uint256 max);
    error TooLittleReceived(uint256 amount, uint256 min);

    /// @dev Amounts are the caller's side: negative paid in, positive paid out (fees included).
    event LiquidityModified(
        address indexed agent,
        bytes32 indexed poolId,
        int24 tickLower,
        int24 tickUpper,
        int256 liquidityDelta,
        int128 amount0,
        int128 amount1
    );

    struct Call {
        address agent;
        PoolKey key;
        ModifyLiquidityParams params;
        uint128 limit0;
        uint128 limit1;
    }

    constructor(IPoolManager poolManager_, address hook_) {
        poolManager = poolManager_;
        hook = hook_;
    }

    /// @notice Adds liquidity to the caller's position, paying at most amount0Max/amount1Max.
    function addLiquidity(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint128 amount0Max,
        uint128 amount1Max,
        uint256 deadline
    ) external returns (int128 amount0, int128 amount1) {
        return _modify(key, tickLower, tickUpper, int256(uint256(liquidity)), amount0Max, amount1Max, deadline);
    }

    /// @notice Removes liquidity (0 collects fees only) from the caller's position, receiving at least the minimums.
    function removeLiquidity(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint128 amount0Min,
        uint128 amount1Min,
        uint256 deadline
    ) external returns (int128 amount0, int128 amount1) {
        return _modify(key, tickLower, tickUpper, -int256(uint256(liquidity)), amount0Min, amount1Min, deadline);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        Call memory c = abi.decode(data, (Call));
        (BalanceDelta delta,) = poolManager.modifyLiquidity(c.key, c.params, abi.encode(c.agent));
        (int128 a0, int128 a1) = (delta.amount0(), delta.amount1());
        bool adding = c.params.liquidityDelta > 0;
        _bound(a0, c.limit0, adding);
        _bound(a1, c.limit1, adding);
        _settle(c.key.currency0, c.agent, a0);
        _settle(c.key.currency1, c.agent, a1);
        emit LiquidityModified(
            c.agent, PoolId.unwrap(c.key.toId()), c.params.tickLower, c.params.tickUpper, c.params.liquidityDelta, a0, a1
        );
        return abi.encode(a0, a1);
    }

    function _modify(
        PoolKey calldata key,
        int24 tickLower,
        int24 tickUpper,
        int256 liquidityDelta,
        uint128 limit0,
        uint128 limit1,
        uint256 deadline
    ) private returns (int128, int128) {
        // Unhooked pools would bypass every mandate check.
        if (address(key.hooks) != hook) revert WrongHook(address(key.hooks));
        if (block.timestamp > deadline) revert DeadlinePassed();
        bytes32 salt = bytes32(uint256(uint160(msg.sender)));
        bytes memory ret = poolManager.unlock(
            abi.encode(Call(msg.sender, key, ModifyLiquidityParams(tickLower, tickUpper, liquidityDelta, salt), limit0, limit1))
        );
        return abi.decode(ret, (int128, int128));
    }

    function _bound(int128 amount, uint128 limit, bool adding) private pure {
        if (adding) {
            if (amount < 0 && uint256(-int256(amount)) > limit) revert TooMuchPaid(uint256(-int256(amount)), limit);
        } else if (amount < int256(uint256(limit))) {
            revert TooLittleReceived(amount < 0 ? 0 : uint256(int256(amount)), limit);
        }
    }

    function _settle(Currency currency, address agent, int128 amount) private {
        if (amount < 0) {
            poolManager.sync(currency);
            ERC20(Currency.unwrap(currency)).safeTransferFrom(agent, address(poolManager), uint256(-int256(amount)));
            poolManager.settle();
        } else if (amount > 0) {
            poolManager.take(currency, agent, uint256(int256(amount)));
        }
    }
}
