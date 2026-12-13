export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startCommand } = await import("./server/runtime");
  await startCommand();
}
