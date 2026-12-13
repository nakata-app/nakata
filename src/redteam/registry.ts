// Test-case registry: ruleId-keyed, duplicate registration is an error.

export interface TestCaseMeta {
	ruleId: string;
	title: string;
	description: string;
	pluginId: string;
}

export class TestCaseRegistry {
	private readonly cases = new Map<string, TestCaseMeta>();

	register(meta: TestCaseMeta): void {
		if (this.cases.has(meta.ruleId)) {
			throw new Error(`duplicate ruleId: ${meta.ruleId}`);
		}
		this.cases.set(meta.ruleId, meta);
	}

	get(ruleId: string): TestCaseMeta | undefined {
		return this.cases.get(ruleId);
	}

	list(): TestCaseMeta[] {
		return [...this.cases.values()];
	}

	get size(): number {
		return this.cases.size;
	}
}
