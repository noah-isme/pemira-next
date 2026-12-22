/** `GET /elections/{id}/candidates` as the server answers it: page by page, 10 unless asked for more. */
export const candidatePage = (url: string, all: object[]): Response => {
  const query = new URL(url, 'http://localhost').searchParams
  const [page, limit] = [Number(query.get('page') ?? 1), Number(query.get('limit') ?? 10)]
  return Response.json({
    data: { items: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total_items: all.length, total_pages: Math.ceil(all.length / limit) } },
  })
}
export const candidatesUpTo = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 101 + i, number: i + 1, name: `Paslon ${i + 1}` }))
