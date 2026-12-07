import { createElement, memo } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const plugins = [remarkGfm];
const components: Components = {
  a: ({ href, children }) => createElement("a", { href, target: "_blank", rel: "noreferrer noopener" }, children),
  img: ({ src, alt }) => createElement("a", { href: src, target: "_blank", rel: "noreferrer noopener" }, alt || "查看图片"),
  table: ({ children }) => createElement("div", { className: "markdown-table" }, createElement("table", null, children)),
};

// Agent output is content: never enable raw HTML or automatic remote image loading.
export const MarkdownContent = memo(function MarkdownContent({ text }: { text: string }) {
  return createElement("div", { className: "markdown-content" },
    createElement(Markdown, { remarkPlugins: plugins, components, skipHtml: true }, text));
});
