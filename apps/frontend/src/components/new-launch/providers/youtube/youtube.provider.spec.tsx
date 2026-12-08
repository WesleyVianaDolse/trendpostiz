jest.mock(
  '@gitroom/frontend/components/new-launch/providers/high.order.provider',
  () => ({
    withProvider: (options: any) => options.SettingsComponent,
    PostComment: { COMMENT: 'comment' },
  })
);
jest.mock('@gitroom/react/form/input', () => ({ Input: () => null }));
jest.mock('@gitroom/react/translation/translated-label', () => ({
  TranslatedLabel: ({ label }: any) => <>{label}</>,
}));
jest.mock(
  '@gitroom/frontend/components/new-launch/providers/medium/medium.tags',
  () => ({ MediumTags: () => null })
);
jest.mock('@gitroom/frontend/components/media/media.component', () => ({
  MediaComponent: (props: any) => (
    <div
      data-testid="thumbnail"
      data-width={props.width}
      data-height={props.height}
    >
      <button
        type="button"
        onClick={() =>
          props.onChange({
            target: {
              name: 'thumbnail',
              value: {
                id: 'cover',
                path: 'https://cdn.example/cover.png',
              },
            },
          })
        }
      >
        Choose cover
      </button>
    </div>
  ),
}));
jest.mock(
  '@gitroom/frontend/components/new-launch/providers/youtube/youtube.preview',
  () => ({ YoutubePreview: () => null })
);

import 'reflect-metadata';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { YoutubeSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/youtube.settings.dto';
import { getDefaultProviderSettings } from '@gitroom/frontend/features/publisher/model/provider-rules';
import YoutubeSettings from './youtube.provider';

const submit = jest.fn();

function Form({
  audience,
  declaration,
}: {
  audience?: 'yes' | 'no';
  declaration?: 'yes' | 'no';
}) {
  const form = useForm({
    resolver: classValidatorResolver(YoutubeSettingsDto),
    defaultValues: {
      title: 'Video title',
      type: 'private',
      ...(audience === undefined ? {} : { selfDeclaredMadeForKids: audience }),
      ...(declaration === undefined
        ? {}
        : { hasPaidProductPlacement: declaration }),
    },
  });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(submit)}>
        <YoutubeSettings />
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  );
}

describe('YouTube audience selection', () => {
  beforeEach(() => submit.mockClear());

  it('does not declare an audience in Publisher defaults', () => {
    expect(getDefaultProviderSettings('youtube')).not.toHaveProperty(
      'selfDeclaredMadeForKids'
    );
  });

  it('starts with the channel setting and submits no audience declaration', async () => {
    render(<Form />);
    expect(
      (screen.getAllByRole('combobox')[1] as HTMLSelectElement).value
    ).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][0].selfDeclaredMadeForKids).toBeUndefined();
  });

  it.each(['yes', 'no'] as const)(
    'preserves an existing explicit %s',
    async (audience) => {
      render(<Form audience={audience} />);
      expect(
        (screen.getAllByRole('combobox')[1] as HTMLSelectElement).value
      ).toBe(audience);
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(submit.mock.calls[0][0].selfDeclaredMadeForKids).toBe(audience);
    }
  );

  it('lets the user choose no and then return to the channel setting', async () => {
    render(<Form />);
    const audience = screen.getAllByRole('combobox')[1];
    fireEvent.change(audience, { target: { value: 'no' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][0].selfDeclaredMadeForKids).toBe('no');
    fireEvent.change(audience, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1][0].selfDeclaredMadeForKids).toBeUndefined();
  });

  it('uses a 9:16 cover editor for Shorts and persists the selected image', async () => {
    render(<Form />);
    expect(screen.getByTestId('thumbnail').getAttribute('data-width')).toBe(
      '1280'
    );
    fireEvent.change(
      screen.getByRole('option', { name: 'Short (9:16)' }).closest('select')!,
      {
        target: { value: 'short' },
      }
    );
    expect(screen.getByTestId('thumbnail').getAttribute('data-width')).toBe(
      '1080'
    );
    expect(screen.getByTestId('thumbnail').getAttribute('data-height')).toBe(
      '1920'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose cover' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][0]).toMatchObject({
      thumbnailLayout: 'short',
      thumbnail: { id: 'cover', path: 'https://cdn.example/cover.png' },
      type: 'private',
    });
  });
});

describe('YouTube paid product placement in the launch editor', () => {
  beforeEach(() => submit.mockClear());

  it('leaves the field absent by default and after clearing a choice', async () => {
    render(<Form />);
    const field = screen.getByRole('combobox', {
      name: 'Publicidade paga',
    }) as HTMLSelectElement;
    expect(field.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(submit.mock.calls[0][0])).not.toContain(
      'hasPaidProductPlacement'
    );

    fireEvent.change(field, { target: { value: 'yes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1][0].hasPaidProductPlacement).toBe('yes');

    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(JSON.stringify(submit.mock.calls[2][0])).not.toContain(
      'hasPaidProductPlacement'
    );
  });

  it.each(['yes', 'no'] as const)(
    'loads and submits a previously saved %s',
    async (declaration) => {
      render(<Form audience="no" declaration={declaration} />);
      expect(
        (
          screen.getByRole('combobox', {
            name: 'Publicidade paga',
          }) as HTMLSelectElement
        ).value
      ).toBe(declaration);
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      expect(submit.mock.calls[0][0]).toMatchObject({
        hasPaidProductPlacement: declaration,
        selfDeclaredMadeForKids: 'no',
        type: 'private',
      });
    }
  );
});
