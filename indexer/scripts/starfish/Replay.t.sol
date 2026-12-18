// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

interface Vm {
    function readFileBinary(string calldata) external view returns (bytes memory);
    function store(address, bytes32, bytes32) external;
    function etch(address, bytes calldata) external;
}

interface Entry {
    function verify(bytes calldata, bytes32) external view returns (bool);
}

contract Replay {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    error Rejected(uint256 step);

    function testStream() external {
        (
            address entry,
            address closing,
            address driver,
            address[] memory targets,
            bytes[] memory code,
            bytes[] memory calls,
            bytes32 digest
        ) = abi.decode(vm.readFileBinary("./data.bin"), (address, address, address, address[], bytes[], bytes[], bytes32));

        // Empty EVM, no RPC fork. Only set code checked against the deployment pins.
        for (uint256 i = 0; i < targets.length; i++) vm.etch(targets[i], code[i]);

        // Reproduce the closing constructor's CREATE at nonce 1. No proof-cache
        // state, accepted digest or stream progress is imported from Ethereum.
        address created = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", closing, hex"01")))));
        require(driver == created, "wrong closing driver");
        vm.store(closing, bytes32(0), bytes32(uint256(uint160(driver))));
        try Entry(entry).verify("", digest) returns (bool ok) {
            require(!ok, "digest already recorded");
        } catch {}

        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok,) = entry.call(calls[i]);
            if (!ok) revert Rejected(i);
        }
        require(Entry(entry).verify("", digest), "digest not verified");
    }
}
