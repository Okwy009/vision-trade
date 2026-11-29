'use strict';
const { JsonRpcProvider, Network, Interface, getAddress } = require('ethers');

// Reads an EVM chain over JSON-RPC. Read-only: it never holds or uses a private key.
const ERC20 = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const TRANSFER_TOPIC = ERC20.getEvent('Transfer').topicHash;

function parseTransfer(log) {
  const parsed = ERC20.parseLog({ topics: log.topics, data: log.data });
  return {
    token: getAddress(log.address),
    from: getAddress(parsed.args.from),
    to: getAddress(parsed.args.to),
    value: parsed.args.value, // bigint
    txHash: log.transactionHash,
    logIndex: Number(log.index ?? log.logIndex),
    blockNumber: Number(log.blockNumber),
  };
}

const padTopic = (addr) => '0x' + getAddress(addr).slice(2).toLowerCase().padStart(64, '0');

class EvmChain {
  constructor({ rpcUrl, chainId }) {
    this.provider = new JsonRpcProvider(rpcUrl, Network.from(chainId), { staticNetwork: true });
  }

  blockNumber() {
    return this.provider.getBlockNumber();
  }

  // { status: 1|0, blockNumber, transfers: [...] } or null while the transaction is not yet mined.
  async receipt(txHash) {
    const r = await this.provider.getTransactionReceipt(txHash);
    if (!r) return null;
    const transfers = r.logs.filter((l) => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3).map(parseTransfer);
    return { status: r.status, blockNumber: Number(r.blockNumber), transfers };
  }

  // Token transfers into `to` between two blocks (inclusive).
  async transfersTo({ token, to, fromBlock, toBlock }) {
    const logs = await this.provider.getLogs({ address: token, fromBlock, toBlock, topics: [TRANSFER_TOPIC, null, padTopic(to)] });
    return logs.map(parseTransfer);
  }
}

module.exports = { EvmChain, parseTransfer, TRANSFER_TOPIC };
