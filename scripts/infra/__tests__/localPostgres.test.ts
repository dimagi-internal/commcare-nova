import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

test("the persistent development database publishes only on IPv4 loopback", () => {
	const { postgres } = parse(readFileSync("compose.yaml", "utf8")).services;
	expect(postgres.network_mode).not.toBe("host");
	expect(postgres.ports).toEqual([
		{ target: 5432, published: "5432", host_ip: "127.0.0.1" },
	]);
});
