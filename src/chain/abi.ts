import { parseAbi } from 'viem';

export const SCAFFOLD_ESCROW_ABI = parseAbi([
  'function jobIdFor(address buyer, uint256 nonce) pure returns (bytes32)',
  'function initialize(uint256 nonce, address worker, address arbiter, address token, uint256 budget, uint64 deadline, uint16 qualityThresholdBps, uint8 checkpointCount, uint16[16] weights, bytes32 specHash) returns (bytes32 jobId)',
  'function deposit(bytes32 jobId)',
  'function releaseStreamed(bytes32 jobId, uint8 checkpointIndex, uint16 scoreBps)',
  'function setPause(bytes32 jobId, bool paused)',
  'function refundBuyer(bytes32 jobId)',
  'function finalizeJob(bytes32 jobId)',
  'function getJob(bytes32 jobId) view returns (address buyer, address worker, address arbiter, address token, uint256 budget, uint256 workerPaid, uint256 buyerRefunded, uint64 deadline, uint16 qualityThresholdBps, uint8 checkpointCount, bool deposited, bool paused, bool finalized, bytes32 specHash)',
  'function getCheckpointProgress(bytes32 jobId, uint8 idx) view returns (uint16 weight, uint16 releasedBps)',
  'event JobInitialized(bytes32 indexed jobId, address indexed buyer, address indexed worker, address arbiter, uint256 budget, uint64 deadline, uint16 qualityThresholdBps, bytes32 specHash)',
  'event ReleaseStreamed(bytes32 indexed jobId, uint8 indexed checkpoint, uint16 fromBps, uint16 toBps, uint256 amount)',
]);

export const ERC20_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 value) returns (bool)',
  'function decimals() view returns (uint8)',
]);
