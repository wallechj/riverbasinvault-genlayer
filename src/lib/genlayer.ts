import { createAccount, createClient, generatePrivateKey } from "genlayer-js";
import * as GenLayerChains from "genlayer-js/chains";
import { TransactionHashVariant, TransactionStatus } from "genlayer-js/types";

export type NetworkKey = "studionet" | "testnetBradbury";

export type TxStage = "idle" | "preparing" | "signing" | "pending" | "accepted" | "finalized" | "error";

export interface TxLifecycleState {
  stage: TxStage;
  action: string;
  hash?: string;
  message: string;
}

export interface RoleSigner {
  id: string;
  label: string;
  address: `0x${string}`;
  mode: "temp" | "wallet";
  privateKey?: `0x${string}`;
}

export const STUDIO_RPC = "https://studio.genlayer.com/api";

export function resolveChain(network: NetworkKey) {
  const chainsRecord = GenLayerChains as Record<string, unknown>;
  if (network === "testnetBradbury" && chainsRecord.testnetBradbury) {
    return chainsRecord.testnetBradbury as typeof GenLayerChains.studionet;
  }
  return GenLayerChains.studionet;
}

export function isValidAddress(addr: string): addr is `0x${string}` {
  return /^0x[a-fA-F0-9]{40}$/.test((addr || "").trim());
}

export function formatGen(weiVal: string | number | bigint): string {
  try {
    const w = BigInt(weiVal || 0);
    const whole = w / 1_000_000_000_000_000_000n;
    const frac = (w % 1_000_000_000_000_000_000n).toString().padStart(18, "0").slice(0, 4);
    return `${whole}.${frac} GEN`;
  } catch {
    return "0.0000 GEN";
  }
}

export function parseGenToWei(genStr: string): bigint {
  const cleaned = genStr.trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) throw new Error("Enter a valid positive GEN amount");
  const [whole, frac = ""] = cleaned.split(".");
  const padded = frac.slice(0, 18).padEnd(18, "0");
  return BigInt(whole) * 1_000_000_000_000_000_000n + BigInt(padded);
}

export function createTempRole(id: string, label: string, storagePrefix: string): RoleSigner {
  const keyName = `${storagePrefix}_pk_${id}`;
  let pk: `0x${string}` | null = null;
  if (typeof window !== "undefined") {
    const saved = window.localStorage.getItem(keyName);
    if (saved && /^0x[0-9a-fA-F]{64}$/.test(saved)) pk = saved as `0x${string}`;
  }
  if (!pk) {
    pk = generatePrivateKey() as `0x${string}`;
    if (typeof window !== "undefined") window.localStorage.setItem(keyName, pk);
  }
  const acct = createAccount(pk);
  return {
    id,
    label,
    address: acct.address as `0x${string}`,
    mode: "temp",
    privateKey: pk,
  };
}

export async function getNativeBalanceWei(address: `0x${string}`): Promise<bigint> {
  try {
    const res = await fetch(STUDIO_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }),
    });
    const j = (await res.json()) as { result?: string };
    return j.result ? BigInt(j.result) : 0n;
  } catch {
    return 0n;
  }
}

export async function fundStudioAccount(address: `0x${string}`, amountGen = 25): Promise<bigint> {
  await fetch(STUDIO_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "sim_fundAccount", params: [address, amountGen] }),
  });
  return await getNativeBalanceWei(address);
}

export async function connectInjectedWallet(): Promise<RoleSigner> {
  if (typeof window === "undefined") throw new Error("Browser required");
  const eth = (window as unknown as { ethereum?: { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> } }).ethereum;
  if (!eth) throw new Error("No EVM wallet found. Use a Temporary Role Account above or install MetaMask/Rabby.");
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts?.length) throw new Error("No wallet account authorized");
  return {
    id: "wallet",
    label: "Connected Wallet",
    address: accounts[0] as `0x${string}`,
    mode: "wallet",
  };
}

export async function readContractView<T>(
  network: NetworkKey,
  address: `0x${string}`,
  functionName: string,
  args: unknown[] = []
): Promise<T> {
  const client = createClient({ chain: resolveChain(network) });
  const res = await client.readContract({
    address,
    functionName,
    args: args as never[],
    transactionHashVariant: TransactionHashVariant.LATEST_NONFINAL,
  });
  return res as T;
}

export function formatError(err: unknown, fallback = "Transaction failed."): string {
  if (!err) return fallback;
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message || fallback;
  if (typeof err === "object") {
    const o = err as { shortMessage?: string; message?: string; details?: string; data?: { message?: string; originalError?: { message?: string } } };
    return o.shortMessage || o.data?.originalError?.message || o.data?.message || o.message || o.details || fallback;
  }
  return fallback;
}

async function ensureWalletChain(network: NetworkKey): Promise<void> {
  const eth = (window as unknown as { ethereum?: { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> } }).ethereum;
  if (!eth) return;
  const chain = resolveChain(network);
  const chainIdHex = `0x${chain.id.toString(16)}`;
  const cur = (await eth.request({ method: "eth_chainId" })) as string;
  if (cur?.toLowerCase() === chainIdHex.toLowerCase()) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] });
  } catch (err) {
    const e = err as { code?: number; message?: string; data?: { originalError?: { code?: number; message?: string } } };
    if (e?.code === 4902 || e?.data?.originalError?.code === 4902 || e?.code === -32603 || /4902|unknown|unrecognized/i.test(`${e?.message ?? ""} ${e?.data?.originalError?.message ?? ""}`)) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: chainIdHex, chainName: chain.name, rpcUrls: [...chain.rpcUrls.default.http], nativeCurrency: chain.nativeCurrency }],
      });
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] });
    } else {
      throw new Error(formatError(err, `Failed to switch wallet to ${chain.name}`));
    }
  }
}

export async function writeWithSigner(params: {
  network: NetworkKey;
  contractAddress: `0x${string}`;
  signer: RoleSigner;
  functionName: string;
  args: unknown[];
  valueWei?: bigint;
  actionLabel: string;
  onProgress: (state: TxLifecycleState) => void;
}): Promise<{ hash: `0x${string}`; receipt: unknown }> {
  const { network, contractAddress, signer, functionName, args, valueWei = 0n, actionLabel, onProgress } = params;
  onProgress({ stage: "preparing", action: actionLabel, message: `Preparing ${functionName}() as ${signer.label}...` });

  if (network === "studionet") {
    const bal = await getNativeBalanceWei(signer.address);
    const needed = valueWei + 200_000_000_000_000_000n;
    if (bal < needed) {
      await fundStudioAccount(signer.address, 25);
    }
  }

  let accountArg: unknown = signer.address;
  if (signer.mode === "temp" && signer.privateKey) {
    accountArg = createAccount(signer.privateKey);
  } else {
    await ensureWalletChain(network);
  }

  const client = createClient({
    chain: resolveChain(network),
    account: accountArg as never,
  });

  let fees: { distribution: unknown; feeValue: bigint } | undefined;
  try {
    const est = await client.estimateTransactionFees();
    fees = { distribution: est.distribution, feeValue: est.feeValue };
  } catch {
    fees = undefined;
  }

  onProgress({
    stage: "signing",
    action: actionLabel,
    message: signer.mode === "temp" ? `Signing locally with ${signer.label}...` : "Waiting for wallet signature...",
  });

  const txHash = await client.writeContract({
    address: contractAddress,
    functionName,
    args: args as never[],
    value: valueWei,
    ...(fees ? { fees: fees as never } : {}),
  });

  onProgress({
    stage: "pending",
    action: actionLabel,
    hash: txHash,
    message: "Broadcast to GenLayer validators. Waiting for ACCEPTED consensus...",
  });

  const accepted = await client.waitForTransactionReceipt({
    hash: txHash,
    status: TransactionStatus.ACCEPTED,
    retries: 80,
    interval: 3000,
  });

  const leader = (accepted as { consensus_data?: { leader_receipt?: Array<{ execution_result?: string; genvm_result?: { stderr?: string } }> } })
    ?.consensus_data?.leader_receipt?.[0];
  if (leader?.execution_result === "ERROR") {
    const stderr = leader?.genvm_result?.stderr || "Contract execution reverted on GenVM.";
    const lastLine = stderr.trim().split("\n").pop() || stderr;
    throw new Error(lastLine);
  }

  onProgress({
    stage: "finalized",
    action: actionLabel,
    hash: txHash,
    message: `${actionLabel} ACCEPTED by GenLayer consensus!`,
  });
  return { hash: txHash, receipt: accepted };
}
