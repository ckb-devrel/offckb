import { ScriptInfo, SystemScriptsRecord } from './type';
import { TESTNET_SCRIPTS } from '@ckb-ccc/core/advanced';
import { MAINNET_SCRIPTS } from '@ckb-ccc/core/advanced';
import { TYPE_ID_SCRIPT } from './const';

// spore: https://github.com/sporeprotocol/spore-contract/blob/master/docs/VERSIONS.md

export const TESTNET_SYSTEM_SCRIPTS: SystemScriptsRecord = {
  secp256k1_blake160_sighash_all: {
    name: 'secp256k1_blake160_sighash_all',
    script: TESTNET_SCRIPTS.Secp256k1Blake160 as unknown as ScriptInfo,
  },
  dao: {
    name: 'dao',
    script: TESTNET_SCRIPTS.NervosDao as unknown as ScriptInfo,
  },
  secp256k1_blake160_multisig_all: {
    name: 'secp256k1_blake160_multisig_all',
    script: TESTNET_SCRIPTS.Secp256k1Multisig as unknown as ScriptInfo,
  },
  sudt: {
    name: 'sudt',
    script: {
      codeHash: '0xc5e5dcf215925f7ef4dfaf5f4b4f105bc321c02776d6e7d52a1db3fcd9d011a4',
      hashType: 'type',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0xe12877ebd2c3c364dc46c5c992bcfaf4fee33fa13eebdf82c591fc9825aab769',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  xudt: {
    name: 'xudt',
    script: TESTNET_SCRIPTS.XUdt as unknown as ScriptInfo,
  },
  omnilock: {
    name: 'omnilock',
    script: TESTNET_SCRIPTS.OmniLock as unknown as ScriptInfo,
  },
  anyone_can_pay: {
    name: 'anyone_can_pay',
    script: TESTNET_SCRIPTS.AnyoneCanPay as unknown as ScriptInfo,
  },
  always_success: undefined,
  spore: {
    name: 'spore',
    script: {
      codeHash: '0x685a60219309029d01310311dba953d67029170ca4848a4ff638e57002130a0d',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x5e8d2a517d50fd4bb4d01737a7952a1f1d35c8afc77240695bb569cd7d9d5a1f',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  spore_cluster: {
    name: 'spore_cluster',
    script: {
      codeHash: '0x0bbe768b519d8ea7b96d58f1182eb7e6ef96c541fbd9526975077ee09f049058',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0xcebb174d6e300e26074aea2f5dbd7f694bb4fe3de52b6dfe205e54f90164510a',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  spore_cluster_agent: {
    name: 'spore_cluster_agent',
    script: {
      codeHash: '0x923e997654b2697ee3f77052cb884e98f28799a4270fd412c3edb8f3987ca622',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x52210232292d10c51b48e72a2cea60d8f0a08c2680a97a8ee7ca0a39379f0036',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  spore_cluster_proxy: {
    name: 'spore_cluster_proxy',
    script: {
      codeHash: '0x4349889bda064adab8f49f7dd8810d217917f7df28e9b2a1df0b74442399670a',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0xc5a41d58155b11ecd87a5a49fdcb6e83bd6684d3b72b2f3686f081945461c156',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  spore_extension_lua: {
    name: 'spore_extension_lua',
    script: {
      codeHash: '0x5ff1a403458b436ea4b2ceb72f1fa70a6507968493315b646f5302661cb68e57',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x9b2098e5b6f575b2fd34ffd0212bc1c96e1f9e86fcdb146511849c174dfe0d02',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  ckb_js_vm: {
    name: 'ckb_js_vm',
    script: {
      codeHash: '0x3e9b6bead927bef62fcb56f0c79f4fbd1b739f32dd222beac10d346f2918bed7',
      hashType: 'type',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x756fdaf0d1ba1d2e03dc13c71c967b24021bc054893a766ccee6879c468892d2',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  nostr_lock: {
    name: 'nostr_lock',
    script: {
      codeHash: '0x6ae5ee0cb887b2df5a9a18137315b9bdc55be8d52637b2de0624092d5f0c91d5',
      hashType: 'type',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0xa2a434dcdbe280b9ed75bb7d6c7d68186a842456aba0fc506657dc5ed7c01d68',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  type_id: TYPE_ID_SCRIPT,
  secp256k1_keccak256_sighash_all: undefined,
  secp256k1_keccak256_sighash_all_acpl: undefined,
  secp256k1_blake160_multisig_all_v2: {
    name: 'secp256k1_blake160_multisig_all_v2',
    script: {
      codeHash: '0x36c971b8d41fbd94aabca77dc75e826729ac98447b46f91e00796155dddb0d29',
      hashType: 'data2',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x2eefdeb21f3a3edf697c28a52601b4419806ed60bb427420455cc29a090b26d5',
              index: 0,
            },
            depType: 'depGroup',
          },
        },
      ],
    },
  },
  quantum_resistant_lock: {
    name: 'quantum_resistant_lock',
    script: {
      codeHash: '0x147ecbb5c5127d982ee1362d2c2bb4267803da2eb006d150e88af6caaa0a7eaf',
      hashType: 'data1',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x631d9a6049fb1fc3790e89d9daf35abe535b5e754cd8c3404319319710f0b106',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  auth: undefined,
  funding_lock: undefined,
  commitment_lock: undefined,
};

export const MAINNET_SYSTEM_SCRIPTS: SystemScriptsRecord = {
  secp256k1_blake160_sighash_all: {
    name: 'secp256k1_blake160_sighash_all',
    script: MAINNET_SCRIPTS.Secp256k1Blake160 as unknown as ScriptInfo,
  },
  dao: {
    name: 'dao',
    script: MAINNET_SCRIPTS.NervosDao as unknown as ScriptInfo,
  },
  secp256k1_blake160_multisig_all: {
    name: 'secp256k1_blake160_multisig_all',
    script: MAINNET_SCRIPTS.Secp256k1Multisig as unknown as ScriptInfo,
  },
  sudt: {
    name: 'sudt',
    script: {
      codeHash: '0x5e7a36a77e68eecc013dfa2fe6a23f3b6c344b04005808694ae6dd45eea4cfd5',
      hashType: 'type',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0xc7813f6a415144643970c2e88e0bb6ca6a8edc5dd7c1022746f628284a9936d5',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  xudt: {
    name: 'xudt',
    script: MAINNET_SCRIPTS.XUdt as unknown as ScriptInfo,
  },
  omnilock: {
    name: 'omnilock',
    script: MAINNET_SCRIPTS.OmniLock as unknown as ScriptInfo,
  },
  anyone_can_pay: {
    name: 'anyone_can_pay',
    script: MAINNET_SCRIPTS.AnyoneCanPay as unknown as ScriptInfo,
  },
  always_success: undefined,
  spore: {
    name: 'spore',
    script: {
      codeHash: '0x4a4dce1df3dffff7f8b2cd7dff7303df3b6150c9788cb75dcf6747247132b9f5',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x96b198fb5ddbd1eed57ed667068f1f1e55d07907b4c0dbd38675a69ea1b69824',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  spore_cluster: {
    name: 'spore_cluster',
    script: {
      codeHash: '0x7366a61534fa7c7e6225ecc0d828ea3b5366adec2b58206f2ee84995fe030075',
      hashType: 'data',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0xe464b7fb9311c5e2820e61c99afc615d6b98bdefbe318c34868c010cbd0dc938',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  spore_cluster_agent: undefined,
  spore_cluster_proxy: undefined,
  spore_extension_lua: undefined,
  ckb_js_vm: undefined,
  nostr_lock: {
    name: 'nostr_lock',
    script: {
      codeHash: '0x641a89ad2f77721b803cd50d01351c1f308444072d5fa20088567196c0574c68',
      hashType: 'type',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x99b116dd1e4f1fa903b70112ae672c18bb34241d3d03a9ad555cd2a611be7327',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  type_id: TYPE_ID_SCRIPT,
  secp256k1_keccak256_sighash_all: undefined,
  secp256k1_keccak256_sighash_all_acpl: undefined,
  secp256k1_blake160_multisig_all_v2: {
    name: 'secp256k1_blake160_multisig_all_v2',
    script: {
      codeHash: '0x36c971b8d41fbd94aabca77dc75e826729ac98447b46f91e00796155dddb0d29',
      hashType: 'data2',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x6888aa39ab30c570c2c30d9d5684d3769bf77265a7973211a3c087fe8efbf738',
              index: 0,
            },
            depType: 'depGroup',
          },
        },
      ],
    },
  },
  quantum_resistant_lock: {
    name: 'quantum_resistant_lock',
    script: {
      codeHash: '0x302d35982f865ebcbedb9a9360e40530ed32adb8e10b42fbbe70d8312ff7cedf',
      hashType: 'type',
      cellDeps: [
        {
          cellDep: {
            outPoint: {
              txHash: '0x4598d00df2f3dc8bc40eee38689a539c94f6cc3720b7a2a6746736daa60f500a',
              index: 0,
            },
            depType: 'code',
          },
        },
      ],
    },
  },
  auth: undefined,
  funding_lock: undefined,
  commitment_lock: undefined,
};

export default {
  testnet: TESTNET_SYSTEM_SCRIPTS,
  mainnet: MAINNET_SYSTEM_SCRIPTS,
};
