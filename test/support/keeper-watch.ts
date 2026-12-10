import { connect } from "node:net";

// Loaded through NODE_OPTIONS into every process a test CLI starts, by
// watchKeepers in wait.ts; only the Keeper connects. It sends its pid, and
// the OS closes the connection when the Keeper dies, which is the test's
// signal. unref keeps the connection from holding the Keeper alive.
const socket = process.env.PROOFBOX_TEST_KEEPER_WATCH;
if (socket !== undefined && process.argv[1]?.endsWith("keeper-main.ts")) {
  const client = connect(socket, () => {
    client.write(`${process.pid}\n`);
  });
  client.on("error", () => {});
  client.unref();
}
