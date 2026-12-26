import { viteStaticCopy } from "vite-plugin-static-copy";
import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { controllerPath } from "@mercuryworkshop/scramjet-controller/path";

export default {
	plugins: [
		viteStaticCopy({
			targets: [
				{
					src: scramjetPath + "/*",
					dest: "scramjet",
					// drop the package's own `<name>/dist`
					rename: { stripBase: 2 },
				},
				{
					src: controllerPath + "/*",
					dest: "controller",
					// drop the package's own `<name>/dist`
					rename: { stripBase: 2 },
				},
			],
			watch: {
				reloadPageOnChange: true,
			},
		}),
	],
};
