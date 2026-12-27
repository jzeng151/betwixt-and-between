export function deletePreview(name: string, rows: { type: string; id: string; name: string }[] = [], status = 200) {
	const scenes = rows.filter(row => row.type === 'Scene');
	const impact = { links: 0, spans: 0, rescoped: 0 };
	return Response.json({ name, scenes, move: { ...impact, token: 'move' },
		cascade: { ...impact, token: 'delete' + scenes.map(row => row.id).join('') } }, { status });
}
