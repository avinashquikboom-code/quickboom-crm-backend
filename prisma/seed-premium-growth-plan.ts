import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const PREMIUM_GROWTH_PLAN = {
  name: 'Premium Growth Plan',
  code: 'PREMIUM_GROWTH',
  description:
    'Premium digital marketing solution designed to maximize brand visibility, audience engagement and business growth through high-quality video content, creative posts, complete social media management and performance marketing campaigns.',
  monthlyPrice: 18999,
  quarterlyPrice: 56997,
  halfYearlyPrice: 113994,
  yearlyPrice: 189990,
  isActive: true,
  features: [
    '15 Reels',
    '2 Creative Posts',
    '5 Stories',
    'Complete Social Media Management',
    'Premium Content Strategy & Caption Writing',
    'Advanced Hashtag Research',
    'Meta Ads Campaign Setup & Management',
    'Google Ads Campaign Setup & Management',
    'Detailed Monthly Analytics Report',
    'Priority Graphic Designing',
    'Ads Run Throughout Campaign / Content Execution Period',
    'Meta & Google Ads Budget Paid by Client',
  ],
};

async function main() {
  const existing = await prisma.plan.findUnique({
    where: { code: PREMIUM_GROWTH_PLAN.code },
  });

  if (!existing) {
    const created = await prisma.plan.create({
      data: PREMIUM_GROWTH_PLAN,
    });
    console.log(`Created plan ${created.code} (id=${created.id})`);
  } else {
    const updated = await prisma.plan.update({
      where: { id: existing.id },
      data: {
        name: PREMIUM_GROWTH_PLAN.name,
        description: PREMIUM_GROWTH_PLAN.description,
        monthlyPrice: PREMIUM_GROWTH_PLAN.monthlyPrice,
        quarterlyPrice: PREMIUM_GROWTH_PLAN.quarterlyPrice,
        halfYearlyPrice: PREMIUM_GROWTH_PLAN.halfYearlyPrice,
        yearlyPrice: PREMIUM_GROWTH_PLAN.yearlyPrice,
        features: PREMIUM_GROWTH_PLAN.features,
        isActive: true,
        deletedAt: null,
      },
    });
    console.log(`Updated existing plan ${updated.code} (id=${updated.id})`);
  }
}

main()
  .catch((err) => {
    console.error('Failed to seed Premium Growth Plan:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
