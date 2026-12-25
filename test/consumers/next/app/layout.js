export const metadata = { title: 'consumer: next' };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body data-bundler="next">{children}</body>
    </html>
  );
}
