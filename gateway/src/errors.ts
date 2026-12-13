export function openAIError(
  status: number,
  type: string,
  code: string,
  message: string,
  headers?: HeadersInit,
): Response {
  return Response.json({ error: { message, type, code } }, { status, headers });
}
