// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Minimal ERC-1155 with an open `mint`, used only by the e2e harness.
/// Its runtime bytecode (fixtures/E2E1155.json) is placed on the anvil fork
/// with `anvil_setCode`, so it has no constructor and no storage set at deploy.
interface IERC1155Receiver {
    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4);
}

contract E2E1155 {
    event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value);
    event ApprovalForAll(address indexed account, address indexed operator, bool approved);

    mapping(address => mapping(uint256 => uint256)) public balanceOf;
    mapping(address => mapping(address => bool)) public isApprovedForAll;

    function name() external pure returns (string memory) {
        return "E2E 1155";
    }

    function symbol() external pure returns (string memory) {
        return "E2E1155";
    }

    function uri(uint256) external pure returns (string memory) {
        return 'data:application/json;utf8,{"name":"E2E 1155 item","description":"e2e fixture"}';
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == 0xd9b67a26 || id == 0x0e89341c;
    }

    function mint(address to, uint256 id, uint256 amount) external {
        balanceOf[to][id] += amount;
        emit TransferSingle(msg.sender, address(0), to, id, amount);
    }

    function setApprovalForAll(address operator, bool approved) external {
        isApprovedForAll[msg.sender][operator] = approved;
        emit ApprovalForAll(msg.sender, operator, approved);
    }

    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external {
        require(from == msg.sender || isApprovedForAll[from][msg.sender], "not approved");
        balanceOf[from][id] -= amount;
        balanceOf[to][id] += amount;
        emit TransferSingle(msg.sender, from, to, id, amount);
        if (to.code.length > 0) {
            require(
                IERC1155Receiver(to).onERC1155Received(msg.sender, from, id, amount, data) ==
                    IERC1155Receiver.onERC1155Received.selector,
                "unsafe recipient"
            );
        }
    }
}
