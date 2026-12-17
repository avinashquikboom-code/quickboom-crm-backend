import {
  cleanLocationValue,
  firstValidName,
  isPlaceholderCustomerName,
  resolveCustomerDisplayFields,
} from './customer-display.util';

describe('customer-display.util', () => {
  it('never displays Lead #3875 as primary name when valid business name exists', () => {
    const res = resolveCustomerDisplayFields(
      {
        id: 200,
        name: 'Lead #3875',
        companyName: 'Sangam Shoes Akota',
        city: 'N/A',
      },
      {
        id: 3875,
        title: 'Sangam Shoes Akota',
        companyName: 'Sangam Shoes Akota',
        city: 'Vadodara',
        state: 'Gujarat',
        address: 'Akota, Vadodara',
      },
    );

    expect(res.name).toBe('Sangam Shoes Akota');
    expect(res.companyName).toBe('Sangam Shoes Akota');
    expect(res.city).toBe('Vadodara');
    expect(res.state).toBe('Gujarat');
    expect(res.address).toBe('Akota, Vadodara');
  });

  it('uses contact person when companyName is absent', () => {
    const res = resolveCustomerDisplayFields(
      { id: 201, name: 'Lead #3876', companyName: null, city: 'Pune' },
      { id: 3876, firstName: 'Rahul', lastName: 'Sharma', title: null, companyName: null, city: 'Pune' },
    );
    expect(res.name).toBe('Rahul Sharma');
    expect(res.companyName).toBe('Rahul Sharma');
    expect(res.city).toBe('Pune');
  });

  it('cleans placeholder location and name strings', () => {
    expect(cleanLocationValue('N/A')).toBeNull();
    expect(cleanLocationValue('  null ')).toBeNull();
    expect(cleanLocationValue('Akota')).toBe('Akota');
    expect(isPlaceholderCustomerName('Lead #3875')).toBe(true);
    expect(isPlaceholderCustomerName('HDFC Bank')).toBe(false);
    expect(firstValidName('Lead #3875', 'Sangam Shoes Akota')).toBe('Sangam Shoes Akota');
  });
});
