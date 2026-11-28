export async function writeScheduledAuditBestEffort(
  writeAudit: () => Promise<void>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    await writeAudit();
  } catch (error) {
    onFailure(error);
  }
}
