// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";

/// @notice The only router the guard hook accepts. Agent identity is msg.sender, so it cannot be spoofed.
contract GuardedRouter is IUnlockCallback {
    using SafeTransferLib for ERC20;

    IPoolManager public immutable poolManager;
    address public immutable hook;

    error NotPoolManager();
    error WrongHook(address hooks);
    error DeadlinePassed();
    error TooLittleReceived(uint256 amountOut, uint256 minAmountOut);

    event Swapped(address indexed agent, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, address recipient);

    struct Call {
        address payer;
        PoolKey key;
        bool zeroForOne;
        uint128 amountIn;
        uint128 minAmountOut;
        address recipient;
    }

    constructor(IPoolManager poolManager_, address hook_) {
        poolManager = poolManager_;
        hook = hook_;
    }

    /// @notice Exact-input swap on a guarded pool. Output goes to `recipient`, which the hook pins to the agent.
    function swap(
        PoolKey calldata key,
        bool zeroForOne,
        uint128 amountIn,
        uint128 minAmountOut,
        address recipient,
        uint256 deadline
    ) external returns (uint256 amountOut) {
        // Unhooked pools would bypass every mandate check.
        if (address(key.hooks) != hook) revert WrongHook(address(key.hooks));
        if (block.timestamp > deadline) revert DeadlinePassed();
        bytes memory ret =
            poolManager.unlock(abi.encode(Call(msg.sender, key, zeroForOne, amountIn, minAmountOut, recipient)));
        amountOut = abi.decode(ret, (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        Call memory c = abi.decode(data, (Call));

        BalanceDelta delta = poolManager.swap(
            c.key,
            SwapParams({
                zeroForOne: c.zeroForOne,
                amountSpecified: -int256(uint256(c.amountIn)),
                sqrtPriceLimitX96: c.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            abi.encode(c.payer, c.recipient)
        );

        (Currency cIn, Currency cOut) = c.zeroForOne ? (c.key.currency0, c.key.currency1) : (c.key.currency1, c.key.currency0);
        (int128 dIn, int128 dOut) = c.zeroForOne ? (delta.amount0(), delta.amount1()) : (delta.amount1(), delta.amount0());
        uint256 paid = uint256(uint128(-dIn));
        uint256 out = uint256(uint128(dOut));
        if (out < c.minAmountOut) revert TooLittleReceived(out, c.minAmountOut);

        poolManager.sync(cIn);
        ERC20(Currency.unwrap(cIn)).safeTransferFrom(c.payer, address(poolManager), paid);
        poolManager.settle();
        poolManager.take(cOut, c.recipient, out);

        emit Swapped(c.payer, Currency.unwrap(cIn), Currency.unwrap(cOut), paid, out, c.recipient);
        return abi.encode(out);
    }
}
