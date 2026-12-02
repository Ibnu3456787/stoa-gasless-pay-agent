// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Agent1271Wallet} from "../src/Agent1271Wallet.sol";

/// Minimal Foundry test harness without forge-std (keeps the repo dependency-free).
interface Vm {
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest)
        external
        returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function expectRevert() external;
}

contract MockToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract Agent1271WalletTest {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
    bytes4 internal constant MAGIC = 0x1626ba7e;
    bytes4 internal constant INVALID = 0xffffffff;

    uint256 internal constant OWNER_PK = 0xA11CE;
    uint256 internal constant STRANGER_PK = 0xBAD5EED;

    Agent1271Wallet internal wallet;
    MockToken internal token;
    bytes32 internal digest = keccak256("stoa eip-3009 authorization digest");

    function setUp() public {
        wallet = new Agent1271Wallet(vm.addr(OWNER_PK));
        token = new MockToken();
    }

    function _sig(uint256 pk, bytes32 d) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    function test_OwnerSignatureIsValid() public {
        require(wallet.isValidSignature(digest, _sig(OWNER_PK, digest)) == MAGIC, "owner sig rejected");
    }

    function test_StrangerSignatureIsInvalid() public {
        require(wallet.isValidSignature(digest, _sig(STRANGER_PK, digest)) == INVALID, "stranger sig accepted");
    }

    function test_WrongDigestIsInvalid() public {
        bytes memory sig = _sig(OWNER_PK, digest);
        require(wallet.isValidSignature(keccak256("other"), sig) == INVALID, "wrong digest accepted");
    }

    function test_ShortSignatureIsInvalid() public {
        require(wallet.isValidSignature(digest, hex"1234") == INVALID, "short sig accepted");
    }

    function test_MalleableSignatureIsInvalid() public {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(OWNER_PK, digest);
        // Flip s to the high-s counterpart (n - s) and flip v: the classic
        // malleable twin must be rejected by the low-s rule.
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 sHigh = bytes32(n - uint256(s));
        uint8 vFlip = v == 27 ? 28 : 27;
        require(
            wallet.isValidSignature(digest, abi.encodePacked(r, sHigh, vFlip)) == INVALID,
            "malleable sig accepted"
        );
    }

    function test_RescueByOwner() public {
        token.mint(address(wallet), 100);
        vm.prank(vm.addr(OWNER_PK));
        wallet.rescue(address(token), vm.addr(STRANGER_PK), 40);
        require(token.balanceOf(vm.addr(STRANGER_PK)) == 40, "rescue amount wrong");
        require(token.balanceOf(address(wallet)) == 60, "wallet balance wrong");
    }

    function test_RescueByStrangerReverts() public {
        token.mint(address(wallet), 100);
        vm.prank(vm.addr(STRANGER_PK));
        vm.expectRevert();
        wallet.rescue(address(token), vm.addr(STRANGER_PK), 40);
    }
}
