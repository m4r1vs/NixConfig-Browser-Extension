import { resolveBridgeDir } from "../shared/paths";
import {
  NativeMessageDecoder,
  type WireMessage,
  encodeNativeMessage,
} from "../shared/protocol";
import { NativeBridgeHost } from "./bridge";

function writeNativeFrame(msg: WireMessage): void {
  const frame = encodeNativeMessage(msg);
  process.stdout.write(frame);
}

async function main(): Promise<void> {
  const bridge = new NativeBridgeHost({
    socketDir: resolveBridgeDir(),
    sendNative: writeNativeFrame,
  });

  const shutdown = () => {
    bridge.stop();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  bridge.start();

  const decoder = new NativeMessageDecoder();
  const reader = Bun.stdin.stream().getReader();

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      let messages: unknown[];
      try {
        messages = decoder.push(value);
      } catch (err) {
        console.error(
          `[nixos-browser-host] framing error: ${err instanceof Error ? err.message : String(err)}`,
        );
        break;
      }
      for (const msg of messages) {
        void bridge.handleNativeMessage(msg);
      }
    }
  } finally {
    bridge.stop();
  }
}

void main();
