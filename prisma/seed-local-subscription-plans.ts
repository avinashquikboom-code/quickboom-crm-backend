import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

type SeedPlanDef = {
  name: string;
  code: string;
  description: string;
  monthlyPrice: number;
  quarterlyPrice: number | null;
  halfYearlyPrice: number | null;
  yearlyPrice: number;
  features: string[];
};

const LOCAL_PLANS: SeedPlanDef[] = [
  {
    name: 'Basic',
    code: 'BASIC_PLAN',
    description: 'Essential social media starter plan with reels, creative posts, and stories.',
    monthlyPrice: 9999,
    quarterlyPrice: 29997,
    halfYearlyPrice: 59994,
    yearlyPrice: 119988,
    features: ['4 Reels', '3 Creative Posts', '1 Influencer Reels', '3 Stories'],
  },
  {
    name: 'Business Growth Plan',
    code: 'BUSINESS_GROWTH',
    description: 'Social media account management with reels, influencer promotion, and content writing.',
    monthlyPrice: 9000,
    quarterlyPrice: null,
    halfYearlyPrice: null,
    yearlyPrice: 90000,
    features: [
      '5 Reels',
      '1 Influencer Promotion',
      'Social Media Account Management',
      'Content Writing & Captions',
    ],
  },
  {
    name: 'Custom Growth Plan',
    code: 'CUSTOM_GROWTH',
    description: 'Tailored growth plan with monthly reels, creative posts, stories, and management.',
    monthlyPrice: 14999,
    quarterlyPrice: 44997,
    halfYearlyPrice: 89994,
    yearlyPrice: 179988,
    features: [
      '12 Reels Per Month',
      '4 Creative Posts',
      '15 Stories',
      'Social Media Management',
    ],
  },
  {
    name: 'Digital Growth Pro Plan',
    code: 'DIGITAL_GROWTH_PRO',
    description: 'High-volume reels, content strategy, caption writing, and advanced hashtag research.',
    monthlyPrice: 32500,
    quarterlyPrice: 97500,
    halfYearlyPrice: 195000,
    yearlyPrice: 390000,
    features: [
      '26 Reels',
      'Social Media Management',
      'Premium Content Strategy & Caption Writing',
      'Advanced Hashtag Research',
    ],
  },
  {
    name: 'Google SEO Management',
    code: 'GOOGLE_SEO_MANAGEMENT',
    description: 'Dedicated Google SEO management, keyword research, on-page optimization, and local SEO.',
    monthlyPrice: 5000,
    quarterlyPrice: null,
    halfYearlyPrice: null,
    yearlyPrice: 6000,
    features: [
      'Google SEO Management',
      'Keyword Research & Analysis',
      'On-Page SEO Optimization',
      'Local SEO Management',
    ],
  },
  {
    name: 'Premium Growth Plan',
    code: 'PREMIUM_GROWTH',
    description: 'Complete social media management with 15 reels, creative posts, and stories.',
    monthlyPrice: 18999,
    quarterlyPrice: 56997,
    halfYearlyPrice: 113994,
    yearlyPrice: 227988,
    features: [
      '15 Reels',
      '2 Creative Posts',
      '5 Stories',
      'Complete Social Media Management',
    ],
  },
  {
    name: 'Premium Package',
    code: 'PREMIUM',
    description: 'Scale plan with product reels, influencer reels, creative posts, and 30 stories.',
    monthlyPrice: 25999,
    quarterlyPrice: null,
    halfYearlyPrice: null,
    yearlyPrice: 249590,
    features: [
      '2 Product Reels',
      '8 Influencer Reels (Total 10 Reels)',
      '8 Creative Posts',
      '30 Stories',
    ],
  },
  {
    name: 'Premium Plan',
    code: 'PREMIUM_PLAN',
    description: 'Full-scale monthly shooting, editing, 30 creative posts, and content strategy.',
    monthlyPrice: 20000,
    quarterlyPrice: 60000,
    halfYearlyPrice: 120000,
    yearlyPrice: 240000,
    features: [
      '30 Reels Shooting & Editing',
      '30 Creative Social Media Posts',
      'Social Media Account Management',
      'Content Planning & Strategy',
    ],
  },
  {
    name: 'Premium Social Media Pro',
    code: 'PREMIUM_SOCIAL_MEDIA_PRO',
    description: '25 monthly reels with shooting/editing, Meta Ads management, and everyday stories.',
    monthlyPrice: 30000,
    quarterlyPrice: 90000,
    halfYearlyPrice: 180000,
    yearlyPrice: 360000,
    features: [
      '13 Reels with Shooting & Editing',
      '12 Reels with Editing Only',
      'Meta Ads Management',
      'Everyday Stories',
    ],
  },
  {
    name: 'Prime',
    code: 'PRIME',
    description: 'Lead generation scale plan with 300 monthly Meta Ads leads and 3 telecallers.',
    monthlyPrice: 19999,
    quarterlyPrice: null,
    halfYearlyPrice: null,
    yearlyPrice: 239988,
    features: [
      '300 Monthly Meta Ads Leads',
      '3 Assigned Telecallers',
      'All Surge Plan Features',
      'Complete Lead Management',
    ],
  },
  {
    name: 'Spark',
    code: 'SPARK',
    description: 'Lead generation starter plan with 100 monthly Meta Ads leads and 1 telecaller.',
    monthlyPrice: 4999,
    quarterlyPrice: null,
    halfYearlyPrice: null,
    yearlyPrice: 59988,
    features: [
      '100 Monthly Meta Ads Leads',
      '1 Assigned Telecaller',
      'Meta Ads Lead Collection',
      'Daily Lead Data Management',
    ],
  },
  {
    name: 'Standard Package',
    code: 'STANDARD',
    description: 'Growth plan with 6 reels, 4 creative posts, 2 influencer reels, and 5 stories.',
    monthlyPrice: 14999,
    quarterlyPrice: null,
    halfYearlyPrice: null,
    yearlyPrice: 143990,
    features: ['6 Reels', '4 Creative Posts', '2 Influencer Reels', '5 Stories'],
  },
];

async function main() {
  const dbUrl = String(process.env.DATABASE_URL || '');
  if (!dbUrl.includes('localhost') && !dbUrl.includes('127.0.0.1')) {
    throw new Error(
      `Refusing to run local seed script against non-local DATABASE_URL: ${dbUrl}`,
    );
  }

  for (const plan of LOCAL_PLANS) {
    const existing = await prisma.plan.findFirst({
      where: {
        OR: [
          { code: plan.code },
          { name: { equals: plan.name, mode: 'insensitive' } },
        ],
      },
      include: {
        _count: { select: { subscriptions: true } },
      },
    });

    if (existing) {
      if (existing._count.subscriptions > 0) {
        console.log(
          `PRESERVED (has ${existing._count.subscriptions} subscriptions): ${existing.name} [${existing.code}]`,
        );
        continue;
      }
      await prisma.plan.update({
        where: { id: existing.id },
        data: {
          name: plan.name,
          description: plan.description,
          monthlyPrice: plan.monthlyPrice,
          quarterlyPrice: plan.quarterlyPrice,
          halfYearlyPrice: plan.halfYearlyPrice,
          yearlyPrice: plan.yearlyPrice,
          features: plan.features,
          isActive: true,
          showOnCustomerApp: true,
          showOnWebsite: true,
          deletedAt: null,
        },
      });
      console.log(`UPDATED: ${plan.name} [${plan.code}]`);
    } else {
      await prisma.plan.create({
        data: {
          name: plan.name,
          code: plan.code,
          planType: 'STANDARD',
          description: plan.description,
          monthlyPrice: plan.monthlyPrice,
          quarterlyPrice: plan.quarterlyPrice,
          halfYearlyPrice: plan.halfYearlyPrice,
          yearlyPrice: plan.yearlyPrice,
          features: plan.features,
          isActive: true,
          showOnCustomerApp: true,
          showOnWebsite: true,
          isDefaultCustomerApp: false,
          isDefaultWebsite: false,
        },
      });
      console.log(`CREATED: ${plan.name} [${plan.code}]`);
    }
  }

  const totalPlans = await prisma.plan.count({ where: { deletedAt: null } });
  console.log(`TOTAL_ACTIVE_PLANS_IN_DB: ${totalPlans}`);
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
