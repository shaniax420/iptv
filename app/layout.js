export const metadata = {
  title: 'Xtream JSON API',
  description: 'Xtream JSON API + HLS streaming gateway.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
