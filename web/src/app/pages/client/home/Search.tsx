import React from 'react';
import { SearchPage } from '../../../features/message-search/SearchPage';
import { useHomeRooms } from './useHomeRooms';

export function HomeSearch() {
  return <SearchPage rooms={useHomeRooms()} scope="home" placeName="Home" />;
}
