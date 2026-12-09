const appName = process.env.NEXT_PUBLIC_APP_NAME || "NFT Marketplace";

export const config = {
  appName,
  appDescription:
    process.env.NEXT_PUBLIC_APP_DESCRIPTION ||
    "A self-hosted NFT marketplace: browse, list, buy and make offers.",
  appLogo: "/logo.svg",
  appUrl:
    process.env.NEXT_PUBLIC_APP_URL ||
    "http://localhost:3000",
  appOgImage: "/opengraph-image",
  privacyMarkdown: "/privacy.md",
  termsMarkdown: "/terms.md",
  socialLinks: {
    discord: "#",
    x: "#"
  },
  header: {
    links: [
      {
        label: "Collections",
        url: "/collections"
      }
    ]
  },
  footer: {
    copyright: `© ${new Date().getFullYear()} ${appName}. All rights reserved.`,
    columns: [
      {
        label: "Products",
        links: [
          {
            label: "Collections",
            url: "/collections"
          }
        ]
      },
      {
        label: "Contact Us",
        links: [
          {
            label: "Partnership",
            url: "#"
          },
          {
            label: "Support",
            url: "#"
          }
        ]
      },
      {
        label: "Resources",
        links: [
          {
            label: "Blog",
            url: "#"
          },
          {
            label: "Privacy Policy",
            url: "/privacy"
          },
          {
            label: "Terms of Service",
            url: "/terms"
          }
        ]
      }
    ]
  }
}