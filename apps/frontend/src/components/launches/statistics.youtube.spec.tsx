import { fireEvent, render, screen } from '@testing-library/react';
import useSWR from 'swr';
import { StatisticsModal } from './statistics';

jest.mock('swr', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@gitroom/helpers/utils/custom.fetch', () => ({
  useFetch: jest.fn(),
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT: () => (_: string, fallback: string) => fallback,
}));
jest.mock('@gitroom/react/translation/translated-label', () => ({
  TranslatedLabel: ({ label }: { label: string }) => <>{label}</>,
}));
jest.mock('@gitroom/frontend/components/analytics/chart-social', () => ({
  ChartSocial: () => <div data-testid="chart" />,
}));
jest.mock('./missing-release.modal', () => ({
  MissingReleaseModal: () => null,
}));
jest.mock('@gitroom/frontend/components/layout/loading', () => ({
  LoadingComponent: () => null,
}));

function mockAnalytics(data: object[]) {
  (useSWR as jest.Mock).mockImplementation((key: string) => ({
    data: key.startsWith('/analytics') ? data : { clicks: [] },
    isLoading: false,
  }));
}

describe('StatisticsModal and YouTube public views', () => {
  it.each(['0', '9007199254740993'])(
    'displays %s as a lifetime total without a date range or chart',
    (total) => {
      mockAnalytics([
        {
          label: 'Views',
          period: 'lifetime',
          data: [{ date: '2026-11-16', total }],
        },
      ]);
      render(<StatisticsModal postId="youtube-post" />);
      expect(screen.getByText('Visualizações acumuladas')).toBeTruthy();
      expect(screen.getByText(total)).toBeTruthy();
      expect(
        screen.getByText(/visualizações compartilhadas na TV/)
      ).toBeTruthy();
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByTestId('chart')).toBeNull();
    }
  );

  it('keeps the date selector, chart and period total for other platforms', () => {
    mockAnalytics([
      {
        label: 'Views',
        data: [
          { date: '2026-11-16', total: 2 },
          { date: '2026-11-17', total: 3 },
        ],
        percentageChange: 4,
      },
    ]);
    render(<StatisticsModal postId="other-post" />);
    expect(screen.getByText('Views')).toBeTruthy();
    expect(screen.getByText('5')).toBeTruthy();
    expect(screen.getByTestId('chart')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '30' } });
    expect(useSWR).toHaveBeenCalledWith(
      '/analytics/post/other-post?date=30',
      expect.any(Function),
      expect.any(Object)
    );
    expect(screen.queryByText('Visualizações acumuladas')).toBeNull();
  });
});
