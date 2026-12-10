import React from 'react';
import { Box, Text, Icon, Icons, Button, MenuItem, Spinner } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { AsyncState, AsyncStatus, lastData } from '../../../hooks/useAsyncCallback';
import type { EventContent } from './developerData';
import { CutoutCard } from '../../../components/cutout-card';

type AccountDataListProps = {
  title: string;
  description: string;
  data: AsyncState<Map<string, EventContent> | undefined>;
  expand: boolean;
  onExpandToggle: (expand: boolean) => void;
  onSelect: (type: string | null) => void;
};
export function AccountDataList({
  title,
  description,
  data,
  expand,
  onExpandToggle,
  onSelect,
}: AccountDataListProps) {
  // A list read again keeps what it showed until the new answer.
  const types = lastData(data);

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title={title}
        description={description}
        after={
          <Button
            onClick={() => onExpandToggle(!expand)}
            variant="Secondary"
            fill="Soft"
            size="300"
            radii="300"
            outlined
            before={
              <Icon src={expand ? Icons.ChevronTop : Icons.ChevronBottom} size="100" filled />
            }
          >
            <Text size="B300">{expand ? 'Collapse' : 'Expand'}</Text>
          </Button>
        }
      />
      {expand && data.status === AsyncStatus.Loading && !types && (
        <Spinner variant="Primary" fill="Solid" size="300" />
      )}
      {expand && data.status === AsyncStatus.Error && (
        <Text role="alert" size="T200">
          {data.error instanceof Error ? data.error.message : String(data.error)}
        </Text>
      )}
      {expand && types && (
        <Box direction="Column" gap="100">
          <Box justifyContent="SpaceBetween">
            <Text size="L400">Events</Text>
            <Text size="L400">Total: {types.size}</Text>
          </Box>
          <CutoutCard>
            <MenuItem
              variant="Surface"
              fill="None"
              size="300"
              radii="0"
              before={<Icon size="50" src={Icons.Plus} />}
              onClick={() => onSelect(null)}
            >
              <Box grow="Yes">
                <Text size="T200" truncate>
                  Add New
                </Text>
              </Box>
            </MenuItem>
            {[...types.keys()].sort().map((type) => (
              <MenuItem
                key={type}
                variant="Surface"
                fill="None"
                size="300"
                radii="0"
                after={<Icon size="50" src={Icons.ChevronRight} />}
                onClick={() => onSelect(type)}
              >
                <Box grow="Yes">
                  <Text size="T200" truncate>
                    {type}
                  </Text>
                </Box>
              </MenuItem>
            ))}
          </CutoutCard>
        </Box>
      )}
    </SequenceCard>
  );
}
