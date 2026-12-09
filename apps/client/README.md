This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Configuration

- Chain, Seaport address, API URL and branding come from environment variables; see `.env.example`.
- Logo, social links and navigation links are stored in `/src/lib/config.ts`.
- Supported tokens are stored in `/src/lib/tokens.ts`.
- Styling and theme follow Tailwind CSS configuration in `tailwind.config.ts` and `/src/app/globals.css`.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.
