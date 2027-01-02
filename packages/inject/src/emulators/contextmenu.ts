import { ExecutionContextWrapper } from "../context";
import { Chromebound } from "../types";
import { setupAlwaysLastBubble } from "./alwaysLastBubble";

export function setupContextMenu(
	{ self, rpc, is }: ExecutionContextWrapper,
	addAlwaysLastEventListener: ReturnType<typeof setupAlwaysLastBubble>
) {
	addAlwaysLastEventListener(self.document, "contextmenu", (e: MouseEvent) => {
		if (e.defaultPrevented) return;
		e.preventDefault();
		e.stopPropagation();
		e.stopImmediatePropagation();
		const target = e.target;
		const selection = getSelection()?.toString();

		const resp: Chromebound["contextmenu"][0] = {
			x: e.clientX,
			y: e.clientY,
			selection,
		};

		if (is.image(target)) {
			const targetImage = target as HTMLImageElement;
			resp.image = {
				src: targetImage.src,
				width: targetImage.naturalWidth,
				height: targetImage.naturalHeight,
			};
		} else if (is.anchor(target)) {
			const targetAnchor = target as HTMLAnchorElement;
			resp.anchor = {
				href: targetAnchor.href,
			};
		} else if (is.video(target)) {
			const targetVideo = target as HTMLVideoElement;
			resp.video = {
				src: targetVideo.currentSrc,
				width: targetVideo.videoWidth,
				height: targetVideo.videoHeight,
			};
		}

		rpc.call("contextmenu", resp);
	});
}
