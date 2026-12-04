declare module '*.html' {
  const content: string;
  export default content;
}

declare module '*.png' {
  const content: ArrayBuffer;
  export default content;
}

declare module '*.webmanifest' {
  const content: string;
  export default content;
}

declare module '*/driver-sw.js' {
  const content: string;
  export default content;
}

declare module '*/login.js' {
  const content: string;
  export default content;
}
