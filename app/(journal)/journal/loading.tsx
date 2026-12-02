import Loading from "@journal/loading";

/**
 * Every journal tab shares this boundary, so the URL and the sidebar highlight
 * commit immediately and the page frame paints while the destination route
 * loads. Without it the previous page stays frozen until that route is ready.
 */
export default Loading;
