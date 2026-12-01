import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {},
  withAnnotations: {
    storage: {
      vmServiceUrl: 'ws://127.0.0.1:54321/abc123=/ws',
      annotations: [
        {
          id: 'ann_1',
          widgetName: 'FilledButton',
          location: {
            file: 'file:///workspace/lib/features/home/presentation/widgets/home_footer.dart',
            line: 42,
            column: 12
          },
          textPreview: 'Book now',
          widgetPath: ['HomePage', 'HomeFooter', 'FilledButton'],
          intent: 'change',
          feedback: 'Increase top padding by 4px',
          createdAt: 1700000000000
        }
      ]
    }
  }
})
