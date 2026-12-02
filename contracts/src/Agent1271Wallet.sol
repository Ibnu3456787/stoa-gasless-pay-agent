// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title Agent1271Wallet — minimal ERC-1271 contract wallet for EIP-3009 payments
/// @notice Holds USDG and authorizes EIP-3009 `transferWithAuthorization`
///         (bytes-signature overload) via ERC-1271: the USDG contract calls
///         `isValidSignature(digest, signature)` on this wallet, which accepts
///         only ECDSA signatures by the immutable owner EOA.
/// @dev Deliberately minimal: one owner, no upgradeability, no arbitrary-call
///      surface beyond owner-only token rescue. Built to prove that a
///      contract-wallet agent (no EOA key custody at payment time beyond the
///      owner's signing key) can pay Stoa services gaslessly: the owner signs
///      the EIP-712 authorization digest, a relayer submits it.
contract Agent1271Wallet {
    /// @notice ERC-1271 magic value returned for a valid signature.
    bytes4 internal constant MAGIC = 0x1626ba7e;

    /// @notice The only EOA whose signatures this wallet accepts.
    address public immutable owner;

    event Rescued(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error RescueFailed();

    constructor(address owner_) {
        owner = owner_;
    }

    /// @notice ERC-1271 signature check.
    /// @param hash The EIP-712 digest USDG computed for the authorization.
    /// @param signature 65-byte ECDSA signature (r, s, v) by `owner` over `hash`.
    /// @return magicValue 0x1626ba7e if valid, 0xffffffff otherwise.
    function isValidSignature(bytes32 hash, bytes calldata signature)
        external
        view
        returns (bytes4 magicValue)
    {
        if (signature.length != 65) return 0xffffffff;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        // Reject malleable signatures (EIP-2 low-s rule), like OpenZeppelin ECDSA.
        if (uint256(s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0) {
            return 0xffffffff;
        }
        if (v != 27 && v != 28) return 0xffffffff;
        address signer = ecrecover(hash, v, r, s);
        if (signer == address(0) || signer != owner) return 0xffffffff;
        return MAGIC;
    }

    /// @notice Owner-only rescue of ERC-20 tokens held by the wallet.
    function rescue(address token, address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        (bool ok, bytes memory ret) =
            token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert RescueFailed();
        emit Rescued(token, to, amount);
    }

    /// @notice Accept ETH (not needed for EIP-3009, harmless to allow).
    receive() external payable {}
}
