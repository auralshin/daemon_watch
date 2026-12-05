// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPostCheck, SessionRules} from "./AgentAccount.sol";
import {IERC7579Module, IERC7579Execution} from "./interfaces/IERC7579.sol";

/// @notice ERC-7579 executor module that gives any ERC-7579 account the AgentAccount session policy: the agent's
/// session key calls execute() here, and only calls that match the account's rules reach executeFromExecutor.
/// @dev State is keyed by the account (msg.sender for configuration), so the account's owner configures it with
/// ordinary calls from the account. Uninstall clears the session key and pause flag; rules stay stored, so clear them
/// before reinstalling with a different policy.
contract AgentPolicyModule is IERC7579Module, SessionRules {
    uint256 internal constant TYPE_EXECUTOR = 2;
    /// @dev callType single (0x00), execType revert on failure (0x00).
    bytes32 internal constant MODE_SINGLE = bytes32(0);

    struct Config {
        address sessionKey;
        bool paused;
    }

    mapping(address account => Config) public configOf;
    mapping(address account => mapping(address target => mapping(bytes4 selector => Rule))) public rules;
    mapping(address account => mapping(address target => mapping(bytes4 selector => mapping(bytes32 value => bool))))
        public allowedValue;
    mapping(address account => mapping(address target => mapping(bytes4 selector => mapping(uint256 arg => bytes32))))
        public exactValue;

    event SessionKeySet(address indexed account, address sessionKey);
    event RuleSet(address indexed account, address indexed target, bytes4 indexed selector, Rule rule);
    event AllowedValueSet(address indexed account, address indexed target, bytes4 indexed selector, bytes32 value, bool allowed);
    event ExactValueSet(address indexed account, address indexed target, bytes4 indexed selector, uint256 arg, bytes32 value);
    event PausedSet(address indexed account, bool paused);

    /// @param data abi.encode(sessionKey)
    function onInstall(bytes calldata data) external {
        _setSessionKey(abi.decode(data, (address)));
    }

    function onUninstall(bytes calldata) external {
        delete configOf[msg.sender];
        emit SessionKeySet(msg.sender, address(0));
    }

    function isModuleType(uint256 moduleTypeId) external pure returns (bool) {
        return moduleTypeId == TYPE_EXECUTOR;
    }

    function setSessionKey(address sessionKey) external {
        _setSessionKey(sessionKey);
    }

    function setRule(address target, bytes4 selector, Rule calldata rule) external {
        rules[msg.sender][target][selector] = rule;
        emit RuleSet(msg.sender, target, selector, rule);
    }

    function setAllowedValue(address target, bytes4 selector, bytes32 value, bool allowed) external {
        allowedValue[msg.sender][target][selector][value] = allowed;
        emit AllowedValueSet(msg.sender, target, selector, value, allowed);
    }

    function setExactValue(address target, bytes4 selector, uint256 arg, bytes32 value) external {
        exactValue[msg.sender][target][selector][arg] = value;
        emit ExactValueSet(msg.sender, target, selector, arg, value);
    }

    function setPaused(bool paused) external {
        configOf[msg.sender].paused = paused;
        emit PausedSet(msg.sender, paused);
    }

    /// @notice The session key's only entry point: a value-free call from `account` that matches its rules.
    function execute(address account, address target, bytes calldata data) external returns (bytes memory) {
        Config memory c = configOf[account];
        if (msg.sender != c.sessionKey || c.sessionKey == address(0) || data.length < 4) revert NotAllowed();
        bytes4 selector = bytes4(data[:4]);
        Rule memory r = rules[account][target][selector];
        _authorize(r, c.paused, account, data, allowedValue[account][target][selector], exactValue[account][target][selector]);
        bytes[] memory ret =
            IERC7579Execution(account).executeFromExecutor(MODE_SINGLE, abi.encodePacked(target, uint256(0), data));
        if (r.postCheck != address(0)) IPostCheck(r.postCheck).check(account, target, c.paused);
        return ret[0];
    }

    function _setSessionKey(address sessionKey) private {
        configOf[msg.sender].sessionKey = sessionKey;
        emit SessionKeySet(msg.sender, sessionKey);
    }
}
