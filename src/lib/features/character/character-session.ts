// The host owns the name and mode; only the mounted form can undo its text.
export function characterSession(view: () => void) {
	let revision = 0;
	const session = {
		button: undefined as HTMLButtonElement | undefined,
		mount(button: HTMLButtonElement) {
			session.button = button;
			return { destroy() { session.button = undefined; } };
		},
		typed() { revision++; },
		finish: undefined as ((cancel: boolean) => Promise<boolean>) | undefined,
		async cancel() {
			const before = revision;
			const finish = session.finish;
			if (await finish?.(true) && session.finish === finish && before === revision) view();
		},
		async done() {
			const finish = session.finish;
			if (await finish?.(false) && session.finish === finish) view();
		}
	};
	return session;
}
