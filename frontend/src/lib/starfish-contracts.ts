// Source: z0r0z/tacit dapp/starfish/tracker-config.js (a956fa4ee).
export const contracts = {
  alpha: [
    {
      name: "Chain",
      note: "blocks, deposits, exits",
      addr: "0x0000000000000c9e1d42cbd694a1dd3715e22d83",
    },
    {
      name: "Seats",
      note: "who may land a block, and when",
      addr: "0x000000000001d9435df37952cec1fa0745303698",
    },
    {
      name: "Boxes",
      note: "deposit and exit boxes",
      addr: "0x000000000000405778dce503380cfc52cd3b4116",
    },
    {
      name: "Zap",
      note: "one-step deposit",
      addr: "0x0000000000002b78a4b9cdfc4578cd47576b6d16",
    },
    {
      name: "Ziren leg",
      note: "hash-based proof check",
      addr: "0x000000000001a487b4bf52ac31f5f678f6375644",
    },
    {
      name: "Ziren verifier",
      note: "checks the Ziren proof",
      addr: "0x00000000000142412d89f92d9bb215f96cf8741d",
    },
    {
      name: "SP1 leg",
      note: "second proof check",
      addr: "0x0000000000014948b52365a4bf3456aa6cd4a5a1",
    },
    {
      name: "SP1 verifier",
      note: "checks the SP1 proof",
      addr: "0x0000000000018f42cc24fb231a34e79ab7a88ff4",
    },
    {
      name: "Hasher",
      note: "the pool hash",
      addr: "0x000000000001ff6d6228b14c7120565e801fbc0e",
    },
  ],
  beta: [
    {
      name: "Chain",
      note: "blocks, deposits, exits",
      addr: "0x000000000000001a8f86d612db457d7c0252a282",
    },
    {
      name: "Turns",
      note: "who may land a block, and when",
      addr: "0x000000000001c30175a9c8d3f72cd1b756fcd312",
    },
    {
      name: "Boxes",
      note: "deposit and exit boxes",
      addr: "0x0000000000004a589ba6e2eda4b4f4909bba600c",
    },
    {
      name: "Zap",
      note: "one-step deposit",
      addr: "0x0000000000005d6d505cda49ff6c6b2fa23c3632",
    },
    {
      name: "Calls",
      note: "exit and call",
      addr: "0x000000000001d6c63b3b5a3013ab50215c407afb",
    },
    {
      name: "Lens",
      note: "read-only checks",
      addr: "0x0000000000013d13b17f26ed92c1a145c047ef05",
    },
    {
      name: "Ziren leg",
      note: "hash-based proof check",
      addr: "0x0000000000005e0ddc8e5d477bcda62e21b5f1fc",
    },
    {
      name: "Ziren verifier",
      note: "checks the Ziren proof",
      addr: "0x000000000001a133bb85ca514d60ef5a62acbeea",
    },
    {
      name: "SP1 leg",
      note: "second proof check",
      addr: "0x000000000000d3a9d3c6ca12d444d32e4e42681b",
    },
    {
      name: "SP1 verifier",
      note: "checks the SP1 proof",
      addr: "0x000000000000fa120efbce808fb2e21a1fba21f6",
    },
    {
      name: "Hasher",
      note: "the pool hash",
      addr: "0x000000000000d60948f04bae9eef705346924947",
    },
  ],
} as const;
