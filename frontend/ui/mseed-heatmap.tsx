// deno-lint-ignore-file jsx-boolean-value

import { preact, Signal, signals, JSX } from "../dep.ts"

import { combine_mseed_codes }    from "../lib/mseed-parsing.ts";
import type { MSeedMetadata }     from "../lib/mseed-parsing.ts";
import type { QuakeEvent }        from "../lib/quakeml.ts";
import type { MSEED_FileAndMeta } from "../lib/file-input.ts";
import { tremorwasm }             from "../lib/file-input.ts";
import { WorkerPool }             from "../lib/workerpool.ts"
import { type Station }           from "../lib/station-xml.ts";
import { percentile_of_window_min_max } from '../lib/signal-processing.ts'
import { 
    D3Heatmap,
    type OnClickItem as D3OnClickitem,
} from "../ui/d3-heatmap.tsx"

import { 
    SettingsContainer, 
    SettingsEntry, 
    SignalWithDraftValue 
} from "../ui/component-settings.tsx"

import {
    type HoverCallbackPosition, 
    type DataItem as HeatmapDataItem,
    type RGB,
} from "../ui/d3-heatmap.tsx"

import { ContainerWithOverlay } from "../ui/plot-image.tsx"
import {
    HeatmapTimeIndicatorOverlay,
    HoverMarker,
    HoverOverlay,
    MSEED_SelectionOverlays,
} from './mseed-heatmap-overlays.tsx'

import { range } from 'd3';



// 5 minutes atm
export const HARDCODED_BIN_LENGTH_SECONDS:number = 60*5;
// remaining signals shorter than 30 seconds are discarded atm
const HARDCODED_MINIMUM_BIN_LENGTH_SECONDS:number = 30;

const INFERENCE_EVENT_COLOR:RGB = { r: 248, g: 220, b: 70 }


type HeatmapDataItemWithFile = HeatmapDataItem & {
    mseedindex: number,
    timestamp:  number,
}

type EnvelopeHeatmapItem = HeatmapDataItemWithFile & {
    // override
    color: number
}

export type InferenceEvent = {
    code:string,
    time:Date
}

export type OnClickItem = {
    /** Index of the mseed file that was clicked on */
    mseed_index: number, 
    /** The time that was clicked on */
    start_time:  Date
    /** Whether the SHIFT key was pressed during the click */
    shiftkey:    boolean, 
    /** Whether the CTRL key was pressed during the click */
    ctrlkey:     boolean,
}


/** Wrapper around the MSEED-agnostic D3Heatmap */
export class MSEED_Heatmap extends preact.Component<{
    /** MSEED files and metadata */
    $mseeds: Readonly<Signal<MSEED_FileAndMeta[]>>,

    $inference: Readonly<Signal<InferenceEvent[]> >,

    /** Events loaded from QUAKEML files. To be visualized as vertical markers. */
    $events:    Readonly<Signal<QuakeEvent[]> >,

    /** Called when user clicks on a pixel in the heatmap. Receives the
     *  index of the file and the from/to data indices within the file. */
    on_click: (selected:OnClickItem) => void,

    /** Called when user hovers on a pixel in the heatmap. 
     *  Receives the index of the mseed file.  */
    on_mseed_hover?: (mseed_index:number|null) => void,

    /** Called when user hovers on  a pixel with {@link QuakeEvent} events */
    on_events_hover?: (events_indices:number[]) => void,

    /** The currently highlighted station. Can be both input and output. */
    $highlighted_station?: Signal<Station|null>

    /** The currently visible signals in the signal plot and spectrogram */
    $selected_signal_slices?: Readonly<Signal<DataSignalSlice[]>>

    /** Shared hover timestamp synchronized across plots */
    $hover_time?: Signal<Date|null>
}> {
    render(): JSX.Element {
        return <>
        <ContainerWithOverlay
            $is_loading     = {this.$loading_active}
            loading_message = {this.$overlay_message}
        >
            <SettingsContainer
                settings_entries = {this.settings.to_component_settings_entries()}
                // on_apply         = {this.on_new_settings}
            >
                <D3Heatmap
                    $data                  = {this.$heatmap_pixels}
                    $x_axis                = {this.$x_axis}
                    $y_axis                = {this.$y_axis}
                    $y_axis_tick_values    = {this.$y_axis_tick_values}
                    $x_axis_markers        = {this.$itemized_event_timestamps}
                    $y_axis_markers        = {this.$highlighted_rows}
                    $title                 = {this.$title}
                    on_click               = {this.on_heatmap_select}
                    on_hover               = {this.on_heatmap_hover}
                    y_axis_label_formatter = {this.format_station_axis_label}
                    colormap               = 'magma'
                    $heatmap_overlays      = {this.$heatmap_overlays}
                    $plot_overlays         = {this.$plot_overlays}
                    enable_zoom            = {true}
                    ref                    = {(ref) => this.$d3heatmap.value = ref}
                />
            </SettingsContainer>
        </ContainerWithOverlay>
        </>
    }

    /** Parameters modified by the user. */
    settings: MSEED_HeatmapSettings = new MSEED_HeatmapSettings()


    /** $events, aligned to bins/items */
    $itemized_events: Readonly<Signal<ItemizedEvent[]>> = signals.computed(() => {
        const aligned_time_to_original_event_indices: Record<number, number[]> = {}
        for(const event_index in this.props.$events.value) {
            const event:QuakeEvent = this.props.$events.value[event_index]!

            const time:number = event.time.getTime() / 1000;
            const time_aligned:number = time - (time % HARDCODED_BIN_LENGTH_SECONDS);

            const event_indices_at_this_time:number[] = 
                aligned_time_to_original_event_indices[time_aligned] ?? [];
            event_indices_at_this_time.push(Number(event_index));
            
            aligned_time_to_original_event_indices[time_aligned] = 
                event_indices_at_this_time;
        }

        return Object.entries(aligned_time_to_original_event_indices).map(
            ([timestamp, indices]) => ({
                time: new Date(Number(timestamp)*1000), 
                original_event_indices: indices
            })
        )
    })

    /** Timestamps of $itemized_events */
    $itemized_event_timestamps:Readonly<Signal<number[]>> = signals.computed(() => {
        return this.$itemized_events.value.map( e => e.time.getTime() / 1000 )
    })

    $mseed_meta:Readonly<Signal<MSeedMetadata[]>> = signals.computed(() => {
        return this.props.$mseeds.value.map( mseed => mseed.meta )
    })


    /** Heatmap colors and axes, itemized in bins of equal size */
    $transformed:Readonly<Signal<TransformedHeatmapData>> = signals.computed(() => {
        const files:MSeedMetadata[] = this.$mseed_meta.value
        const inference:InferenceEvent[] = this.props.$inference.value
        const transformed:TransformedHeatmapData = this.transform_heatmap_data(
            files,
            inference,
            HARDCODED_BIN_LENGTH_SECONDS,
        )
        return transformed;
    })

    /** Input to {@D3Heatmap}, multiplexing between modes */
    $heatmap_pixels:Readonly<Signal<HeatmapDataItemWithFile[]>> = signals.computed(() => {
        // subscriptions first
        const mode: HeatmapColorMode = this.settings.$heatmap_color_mode.value
        const envelope_items: EnvelopeItemsWithMeta|null = this.$envelope_items.value
        const band_power_ratio: BandpowerItemsWithMeta|null = this.$bandratio_items.value

        if(mode == 'envelope' && envelope_items != null)
            return envelope_items.items
        if(mode == 'band_power_ratio' && band_power_ratio != null)
            return band_power_ratio.items
        return this.$transformed.value.items
    })

    $title: Readonly<Signal<string>> = signals.computed( () => {
        const mode: HeatmapColorMode = this.settings.$heatmap_color_mode.value
        const fs_max:number = 
            Math.max(...this.props.$mseeds.value.map( mseed => mseed.meta.samplerate ))

        const f_min: number = this.settings.$envelope_bandpass_fmin.value
        const f_max: number = this.settings.$envelope_bandpass_fmax.value

        const band0_f_min:number = this.settings.$band_power_ratio_band0_fmin.value
        const band0_f_max:number = this.settings.$band_power_ratio_band0_fmax.value
        const band1_f_min:number = this.settings.$band_power_ratio_band1_fmin.value
        const band1_f_max:number = this.settings.$band_power_ratio_band1_fmax.value

        const infty = '∞'
        const f_min_s:string = f_min >= fs_max? infty : f_min.toString()
        const f_max_s:string = f_max >= fs_max? infty : f_max.toString()

        const band0_f_min_s:string = band0_f_min >= fs_max? infty : band0_f_min.toString()
        const band0_f_max_s:string = band0_f_max >= fs_max? infty : band0_f_max.toString()
        const band1_f_min_s:string = band1_f_min >= fs_max? infty : band1_f_min.toString()
        const band1_f_max_s:string = band1_f_max >= fs_max? infty : band1_f_max.toString()

        if(mode == 'envelope')
            return `Timeline - Envelope (${f_min_s} - ${f_max_s} Hz)`
        if(mode == 'band_power_ratio')
            return `Timeline - Band Power Ratio `
            +`(${band0_f_min_s} - ${band0_f_max_s} Hz) `
            +`/ (${band1_f_min_s} - ${band1_f_max_s} Hz)`
        // else
        return `Timeline`
    } )

    $x_axis:Readonly<Signal<Date[]>> = signals.computed(() => {
        return this.$transformed.value.x_axis
    })

    $y_axis:Readonly<Signal<string[]>> = signals.computed(() => {
        return this.$transformed.value.y_axis
    })

    $y_axis_tick_values:Readonly<Signal<number[]>> = signals.computed(() => {
        return build_station_group_ticks(this.$y_axis.value)
    })


    /** Itemize MSEED meta data into bins of equal size */
    transform_heatmap_data(
        files:     MSeedMetadata[], 
        inference: InferenceEvent[],
        bin_length_seconds: number,
    ):TransformedHeatmapData {
        if(files.length == 0) {
            return {
                items: [],
                x_axis: [],
                y_axis: [],
            }
        }

        const inferencemap:Record<string, Date[]> = inference2map(inference)
        const all_times:number[] = files
            .map((item:MSeedMetadata) => [item.starttime.getTime(), item.endtime.getTime()])
            .flat()
            .sort((a:number,b:number)=>a-b)

        const tmin:number   = all_times[0]! / 1000
        const tmax:number   = all_times[all_times.length-1]! / 1000
        // aligning to bin length
        const tstart:number = tmin - (tmin % bin_length_seconds)
        const tend:number   = tmax - (tmax % bin_length_seconds)
        const x_axis:Date[] = 
            range(tstart, tend, bin_length_seconds)
            .map((t:number) => new Date(t*1000))

        const all_codes:string[] = Array.from(
            new Set(files.map((item:MSeedMetadata) => combine_mseed_codes(item)))
        ).sort().reverse()
        const station_colors:Record<string, RGB> = create_station_colors(all_codes)

        const all_items:HeatmapDataItemWithFile[] = []
        for(let fileindex:number = 0; fileindex < files.length; fileindex++) {
            const meta:MSeedMetadata = files[fileindex]!
            const code:string = combine_mseed_codes(meta)

            const meta_start_s:number = meta.starttime.getTime() / 1000
            const meta_end_s:number   = meta.endtime.getTime() / 1000
            // aligning to bin length
            const t0:number = meta_start_s - (meta_start_s % bin_length_seconds)
            const t1:number = meta_end_s - (meta_end_s % bin_length_seconds) + (bin_length_seconds - 0.1)
            const index0:number = (t0 - tstart) / bin_length_seconds
            const index1:number = (t1 - tstart) / bin_length_seconds
            const yindex:number = all_codes.indexOf(code)

            for(let j:number = index0; j < index1 + 1; j++) {
                const timestamp:number = Math.round(j * bin_length_seconds + tstart)
                if(Math.abs(t1 - timestamp) < HARDCODED_MINIMUM_BIN_LENGTH_SECONDS)
                    continue;

                const date:Date = new Date(timestamp * 1000)
                const has_inference:boolean = find_inference(
                    inferencemap,
                    code,
                    date,
                )
                // slightly alternate colors from day to day
                const day_delta:number = 
                    Math.floor(timestamp / 86400) % 2 == 0 ? 3 : -3
                const color:RGB = has_inference
                    ? INFERENCE_EVENT_COLOR
                    : shift_rgb(station_colors[code]!, day_delta)
                all_items.push({
                    x: j,
                    y: yindex,
                    color,
                    mseedindex: fileindex,
                    timestamp,
                })
            }
        }

        return {
            items: all_items,
            x_axis,
            y_axis: all_codes,
        }
    }


    on_heatmap_select = (selected:D3OnClickitem) => {
        const item:HeatmapDataItemWithFile|undefined = 
            this.$heatmap_pixels.value[selected.item_index];
        if(item == undefined) {
            console.error(`No corresponding item for index ${selected.item_index}`)
            return;
        }

        this.props.on_click({
            mseed_index: item.mseedindex, 
            start_time:  new Date(item.timestamp * 1000), 
            shiftkey:    selected.shiftkey, 
            ctrlkey:     selected.ctrlkey
        })
    }

    format_station_axis_label = (index:number, y_axis:string[]): string => {
        return get_station_group_label_at(y_axis, index) ?? ''
    }

    /** Transforming the input $highlighted_station to the y-axis */
    private $highlighted_rows:Readonly<Signal<number[]>> = signals.computed( () => {
        const y_axis:string[] = this.$transformed.value.y_axis
        const station:Station|null = this.props.$highlighted_station?.value ?? null;
        if(station == null)
            return []

        const output:number[] = []
        for(const index in y_axis)
            if(y_axis[index]!.includes(`.${station.code}.`))
                output.push(Number(index))
        return output;
    } )

    $hover_position: Signal<HoverCallbackPosition|null> = new Signal(null)
    /** Current x-axis value that the user hovers on. 
     *  Either in this plot or in another one. */
    readonly $hover_time: Signal<Date|null> = 
        this.props.$hover_time ?? new Signal(null)

    /** Transforming the input $selected_slices to JSX overlays on the heatmap */
    $heatmap_overlays: Readonly<Signal<JSX.Element[]>> = signals.computed( () => {
        if(this.$d3heatmap.value == null)
            return []

        const output:JSX.Element[] = []
        output.push(
            <HoverMarker
                $position  = {this.$hover_position}
                $dataitems = {this.$heatmap_pixels}
                $plotsize  = {this.$d3heatmap.value.$plot_dimensions}
                $rowscols  = {this.$d3heatmap.value.$rowscols}
            />
        )

        if(this.props.$selected_signal_slices != undefined) {
            output.push(
                <MSEED_SelectionOverlays
                    $x_axis    = {this.$x_axis}
                    $y_axis    = {this.$y_axis}
                    $mseeds    = {this.$mseed_meta}
                    $item_size = {this.$d3heatmap.value.$item_size}
                    $slices    = {this.props.$selected_signal_slices}
                    $n_rows    = {this.$d3heatmap.value.$n_rows}
                />
            )
        }
        return output
    } )

    /** Hover time from external plots only (hidden while hovering this heatmap) */
    readonly $external_hover_time: Readonly<Signal<Date|null>> = signals.computed(
        () => this.$hover_position.value != null ? null : this.$hover_time.value
    )

    /** Vertical cursor from other plots and a single-pixel hover indicator */
    $plot_overlays: Readonly<Signal<JSX.Element[]>> = signals.computed( () => {
        if(this.$d3heatmap.value == null)
            return []

        return [
            <HeatmapTimeIndicatorOverlay
                $hover_time     = {this.$external_hover_time}
                $x_axis         = {this.$x_axis}
                $plot_size      = {this.$d3heatmap.value.$plot_dimensions}
                $zoom_transform = {this.$d3heatmap.value.$zoom_transform}
                key             = 'time-indicator'
            />,
            <HoverOverlay 
                $position = {this.$hover_position} 
                $x_axis   = {this.$x_axis}
                $y_axis   = {this.$y_axis}
                key       = 'hover-overlay'
            />,
        ]
    } )


    /** Called when user hovers on a pixel in the heatmap */
    on_heatmap_hover = (position:HoverCallbackPosition|null) => {
        this.$hover_position.value = position
        if(position == null) {
            this.$hover_time.value = null
            this.props.on_mseed_hover?.(null)
            this.props.on_events_hover?.([])
            return;
        }

        if(position.item_index != null) {
            const item:HeatmapDataItemWithFile|undefined = 
                this.$heatmap_pixels.value[position.item_index];
            if(item == undefined) 
                console.error(`No corresponding item for index ${position}`)
                // NOTE 2 self: do not return here bc of on_events_hover()
            else 
                this.props.on_mseed_hover?.(item.mseedindex)
        }


        const time_value_at_hover:Date|undefined = this.$x_axis.value[position.x]
        if(time_value_at_hover == undefined) {
            this.$hover_time.value = null
            console.error(`No time found at hover position x=${position.x}`)
            return;
        }
        this.$hover_time.value = time_value_at_hover

        const event_indices:number[] = 
            this.$itemized_events.value
            .filter( e => e.time.getTime() == time_value_at_hover.getTime() )
            .map( e => e.original_event_indices )
            .flat()
        this.props.on_events_hover?.(event_indices)
    }

    
    /** Individual pixels when mode == 'envelope' */
    $envelope_items: Signal<EnvelopeItemsWithMeta|null> = new Signal(null)

    /** Individual pixels when mode == 'band_power_ratio' */
    $bandratio_items: Signal<BandpowerItemsWithMeta|null> = new Signal(null)

    /** Flag indicating that a long-running computation is running. 
     *  Will show the overlay on top of this component. */
    $loading_active:  Signal<boolean> = new Signal(false)

    /** What message to show in the overlay */
    $overlay_message: Signal<string> = new Signal('Loading...')

    $action_label: Readonly<Signal<string>> = signals.computed(() => {
        if(this.$loading_active.value)
            return 'Heatmap settings (loading...)'
        return 'Heatmap settings'
    })



    // NOTE: cannot use computed() because of async
    #envelope_effect_handle = signals.effect( (async () => {
        //subscriptions first
        const f_min: number = this.settings.$envelope_bandpass_fmin.value
        const f_max: number = this.settings.$envelope_bandpass_fmax.value

        const envelope:EnvelopeItemsWithMeta|null = this.$envelope_items.value
        const mode: HeatmapColorMode = this.settings.$heatmap_color_mode.value
        // no subscribtion, mode is reset when files change
        const mseeds: MSEED_FileAndMeta[] = this.props.$mseeds.peek()
        const base_items: TransformedHeatmapData = this.$transformed.peek()


        if(this.$loading_active.peek())
            return

        if(mode != 'envelope')
            return

        if(!need_to_recompute_signal_envelope(envelope, f_min, f_max))
            return



        this.$loading_active.value = true
        try {
            const computed:EnvelopeItemsWithMeta|Error =
                await compute_envelope_heatmap_items(
                    mseeds,
                    base_items.items,
                    f_min,
                    f_max,
                    (({current, total}) => {
                        this.$overlay_message.value = 
                        `Computing envelope ${current}/${total}`
                })
            )
            if(computed instanceof Error) {
                console.error(computed as Error)
                this.$envelope_items.value = null
                return
            }

            this.$envelope_items.value = computed
        } finally {
            this.$loading_active.value = false
        }
    })  as () => void)


    #bandpower_effect_handle = signals.effect( (async () => {
        // subscriptions first
        const f0_min: number = this.settings.$band_power_ratio_band0_fmin.value
        const f0_max: number = this.settings.$band_power_ratio_band0_fmax.value
        const f1_min: number = this.settings.$band_power_ratio_band1_fmin.value
        const f1_max: number = this.settings.$band_power_ratio_band1_fmax.value

        const bandpower: BandpowerItemsWithMeta|null = this.$bandratio_items.value
        const mode: HeatmapColorMode = this.settings.$heatmap_color_mode.value
        
        // no subscribtion, mode is reset when files change
        const mseeds: MSEED_FileAndMeta[] = this.props.$mseeds.peek()
        const base_items: TransformedHeatmapData = this.$transformed.peek()

        if(this.$loading_active.peek())
            return

        if(mode != 'band_power_ratio')
            return

        if(!need_to_recompute_bandpower_ratio(bandpower, f0_min, f0_max, f1_min, f1_max))
            return

        this.$loading_active.value = true
        try {
            const computed:BandpowerItemsWithMeta|Error =
                await compute_band_power_ratio(
                    mseeds,
                    base_items.items,
                    f0_min,
                    f0_max,
                    f1_min,
                    f1_max,
                    (({current, total}) => {
                        this.$overlay_message.value = 
                            `Computing band power ratio ${current}/${total}`
                    })
                )
            if(computed instanceof Error) {
                console.error(computed as Error)
                this.$bandratio_items.value = null
                return
            }

            this.$bandratio_items.value = computed
        } finally {
            this.$loading_active.value = false
        }
    }) as () => void )



    $d3heatmap: Signal<D3Heatmap|null> = new Signal(null)


    /** - Reset the view back to station colors when files change
     *  - Clear band power ratio / envelope items
     *  - Clear hover position */
    #reset_on_new_files_handle = this.props.$mseeds.subscribe( () => {
        this.settings.$heatmap_color_mode.value = 'station_colors'
        this.settings.$heatmap_color_mode.$draft.value = 'station_colors'
        this.$envelope_items.value  = null
        this.$bandratio_items.value = null
        this.$hover_position.value  = null
    } )

    override componentWillUnmount(): void {
        // cleanup
        this.#envelope_effect_handle()
        this.#bandpower_effect_handle()
        this.#reset_on_new_files_handle()
    }

}

export type DataSignalSlice = {mseed_index:number, start_time:Date, end_time:Date};

type TransformedHeatmapData = {
    items:  HeatmapDataItemWithFile[],
    x_axis: Date[],
    y_axis: string[],
}


/** Proxy for QuakeML events, aligned to items */
type ItemizedEvent = {
    /** Event time aligned to bin length */
    time: Date;

    /** Potentially multiple original events that fall into this item  */
    original_event_indices: number[];
}




function inference2map(inferences:InferenceEvent[]): Record<string, Date[]> {
    const output:Record<string, Date[]> = {}
    for(const inference of inferences) {
        output[inference.code] = (output[inference.code] ?? []).concat([inference.time])
    }
    return output;
}

/** Build y-axis ticks at station group boundaries */
function build_station_group_ticks(y_axis:string[]): number[] {
    if(y_axis.length == 0)
        return []

    const ticks:number[] = []
    let previous_station_code:string|null = null
    for(let row_index:number = 0; row_index < y_axis.length; row_index++) {
        const station_code:string = extract_station_code(y_axis[row_index]!)
        if(previous_station_code == null || station_code != previous_station_code)
            ticks.push(row_index)
        previous_station_code = station_code
    }

    const last_boundary:number = y_axis.length
    const last_tick:number|undefined = ticks[ticks.length - 1]
    if(last_tick != last_boundary)
        ticks.push(last_boundary)
    return ticks
}

/** Resolve the label for a station group at a tick */
function get_station_group_label_at(y_axis:string[], tick_index:number): string | null {
    if(tick_index < 0 || tick_index >= y_axis.length)
        return null
    return extract_station_code(y_axis[tick_index]!)
}

/** Extract station code from combined MSEED code */
function extract_station_code(code:string): string {
    const parts:string[] = code.split('.')
    if(parts.length < 2)
        return code
    return parts[1]!
}

function find_inference(
    inferencemap:Record<string, Date[]>,
    code:string,
    date:Date,
): boolean {
    for(const eventtime of inferencemap[code] ?? []) {
        const event_time_s:number = eventtime.getTime() / 1000
        const event_time_s_aligned:number = 
            event_time_s - (event_time_s % HARDCODED_BIN_LENGTH_SECONDS);
        
        if(event_time_s_aligned * 1000 == date.getTime())
            return true;
    }
    return false;
}



function slice_signal_at_time(
    signal:         Float32Array, 
    frequency:      number, 
    start_seconds:  number, 
    length_seconds: number
): Float32Array|null {
    start_seconds = Math.max(0, start_seconds)
    const end_seconds: number = Math.max(0, start_seconds + length_seconds)
    
    const index0: number = Math.min( start_seconds * frequency, signal.length )
    const index1: number = Math.min( end_seconds * frequency, signal.length )

    if(index1 <= index0)
        return null

    return signal.slice(index0, index1)
}

function maximum(x: Float32Array): number {
    let max: number = -Infinity
    for(const i of x)
        max = Math.max(max, i)
    return max;
}





/** Create data/background colors for stations. */
export function create_station_colors(codes:string[]): Record<string, RGB> {
    const station_indices:Record<string, number> = {}
    const output:Record<string, RGB> = {}
    let next_station_index:number = 0

    for(let row_index:number = 0; row_index < codes.length; row_index++) {
        const code:string = codes[row_index]!
        const station_code:string = get_station_code_from_mseed_code(code)
        if(station_indices[station_code] == undefined) {
            station_indices[station_code] = next_station_index
            next_station_index++
        }
        output[code] = create_station_palette(
            station_indices[station_code]!,
            row_index,
        )
    }
    return output
}

/** Create data and background colors from a station order index. */
export function create_station_palette(
    station_index: number|string,
    row_index:     number = 0,
): RGB {
    const index:number = typeof station_index == 'number'
        ? station_index
        : Number.parseInt(station_index.replace(/\D+/g, ''), 10) || 0
    const hue:number = (index * 137.508) % 360
    const lightness:number = row_index % 2 == 0 ? 0.50 : 0.52
    return hsl_to_rgb(hue, 0.50, lightness)
}

/** Extract station code from a NET.STA.LOC.CHAN string. */
function get_station_code_from_mseed_code(mseed_code:string): string {
    const parts:string[] = mseed_code.split('.')
    return parts[1] ?? mseed_code
}

/** Convert HSL (degrees, 0..1, 0..1) into RGB (0..255). */
function hsl_to_rgb(h:number, s:number, l:number): RGB {
    const hue:number = ((h % 360) + 360) % 360
    const chroma:number = (1 - Math.abs(2 * l - 1)) * s
    const hue_section:number = hue / 60
    const second_component:number = chroma * (1 - Math.abs(hue_section % 2 - 1))

    let r1:number = 0
    let g1:number = 0
    let b1:number = 0

    if(hue_section >= 0 && hue_section < 1) {
        r1 = chroma
        g1 = second_component
    } else if(hue_section >= 1 && hue_section < 2) {
        r1 = second_component
        g1 = chroma
    } else if(hue_section >= 2 && hue_section < 3) {
        g1 = chroma
        b1 = second_component
    } else if(hue_section >= 3 && hue_section < 4) {
        g1 = second_component
        b1 = chroma
    } else if(hue_section >= 4 && hue_section < 5) {
        r1 = second_component
        b1 = chroma
    } else {
        r1 = chroma
        b1 = second_component
    }

    const m:number = l - chroma / 2
    return {
        r: to_rgb_channel(r1 + m),
        g: to_rgb_channel(g1 + m),
        b: to_rgb_channel(b1 + m),
    }
}

/** Convert a 0..1 channel to 0..255. */
function to_rgb_channel(channel:number): number {
    return Math.max(0, Math.min(255, Math.round(channel * 255)))
}

/** Shift all RGB channels by a fixed delta, clamped to 0..255. */
function shift_rgb(rgb:RGB, delta:number): RGB {
    const clamp = (v:number): number => Math.max(0, Math.min(255, v))
    return {
        r: clamp(rgb.r + delta),
        g: clamp(rgb.g + delta),
        b: clamp(rgb.b + delta),
    }
}





type EnvelopeItemsWithMeta = {
    items:   EnvelopeHeatmapItem[]
    /** Minimum and maximum frequencies that were used to compute the envelope */
    band_f: [number, number]
}

function need_to_recompute_signal_envelope(
    envelope: EnvelopeItemsWithMeta|null,
    f_min:    number,
    f_max:    number,
): boolean {
    if(envelope == null)
        return true
    if(f_min != envelope.band_f[0] || f_max != envelope.band_f[1])
        return true

    // TODO: check more fine grained if we need to recompute individual items
    // only recompute those that are obsolete

    return false
}


async function compute_envelope_heatmap_items(
    mseeds:            MSEED_FileAndMeta[],
    base_items:        HeatmapDataItemWithFile[],
    f_min:             number,
    f_max:             number,
    progress_callback: (status:{current:number, total:number}) => void
): Promise<EnvelopeItemsWithMeta|Error> {
    const file_indices: Set<number> = 
        new Set(base_items.map(item => item.mseedindex))
    
    const promises: {promise:Promise<EnvelopeHeatmapItem[]>, index:number}[] = []

    const workerpool = WorkerPool.get_instance()
    for(const index of file_indices) {
        progress_callback({current:index, total:file_indices.size})

        const mseed: MSEED_FileAndMeta|undefined = mseeds[index]
        const file:  File|undefined = mseed?.file
        if(mseed == undefined)
            continue;

        const data:Float32Array|Error = 
            await tremorwasm.read_segment_data(
                file!, 
                {
                    code:      combine_mseed_codes(mseed.meta), 
                    starttime: mseed.meta.starttime,
                }
            )
        if(data instanceof Error)
            return data as Error
        
        const fs:number = mseed.meta.samplerate

        const envelope_promise: Promise<Float32Array|Error> = 
            (await workerpool.compute_envelope(data, fs, f_min, f_max)).promise
        const heatmapitems_promise: Promise<EnvelopeHeatmapItem[]> = 
            convert_envelope_to_heatmap_items(
                envelope_promise, 
                mseed.meta, 
                index, 
                base_items,
            )
        promises.push({index, promise:heatmapitems_promise})
    }


    const all_items: EnvelopeItemsWithMeta['items'] = []
    for(const {promise} of promises) {
        const items: EnvelopeHeatmapItem[] = await promise;

        const colorvalues: number[] = items.map( item => item.color )

        const medians: {max:number, min:number}|Error = 
            percentile_of_window_min_max(colorvalues, 12, 90)
        if(medians instanceof Error)
            // only if empty, should not happen
            continue

        const channel_min:number = medians.min
        const channel_max:number = medians.max

        for(const item of items)
            item.color = (item.color - channel_min) / (channel_max - channel_min)

        all_items.push(...items)
    }

    return {
        items:  all_items,
        band_f: [f_min, f_max],
    }
}




type BandpowerItemsWithMeta = {
    items:   HeatmapDataItemWithFile[]

    /** Minimum and maximum frequencies of the numerator */
    band0_f: [number, number]
    /** Minimum and maximum frequencies of the denominator */
    band1_f: [number, number]
}

function need_to_recompute_bandpower_ratio(
    bandpower: BandpowerItemsWithMeta|null, 
    f0_min:    number, 
    f0_max:    number, 
    f1_min:    number, 
    f1_max:    number,
): boolean {
    if(bandpower == null)
        return true

    if(f0_min != bandpower.band0_f[0]
    || f0_max != bandpower.band0_f[1]
    || f1_min != bandpower.band1_f[0]
    || f1_max != bandpower.band1_f[1])
        return true

    // TODO: check more fine grained if we need to recompute individual items
    // only recompute those that are obsolete

    return false
}

async function compute_band_power_ratio(
    mseeds:            MSEED_FileAndMeta[],
    base_items:        HeatmapDataItemWithFile[],
    f0_min:            number,
    f0_max:            number,
    f1_min:            number,
    f1_max:            number,
    progress_callback: (status:{current:number, total:number}) => void
): Promise<BandpowerItemsWithMeta|Error> {
    const file_indices: Set<number> = 
        new Set(base_items.map(item => item.mseedindex))


    const promises: {promise:Promise<HeatmapDataItemWithFile[]>, index:number}[] = []
    const workerpool = WorkerPool.get_instance()

    for(const index of file_indices) {
        progress_callback({current:index, total:file_indices.size})
        // this.$overlay_message.value = 
            // `Loading ${index}/${file_indices.size}`

        const mseed: MSEED_FileAndMeta|undefined = mseeds[index]
        if(mseed == undefined){
            console.error(`band power ratio: could not find mseed #${index}`)
            continue
        }


        const file: File = mseed.file
        const signal:Float32Array|Error = 
            await tremorwasm.read_segment_data(
                file!, 
                {
                    code:combine_mseed_codes(mseed.meta), 
                    starttime:mseed.meta.starttime
                }
            )
        if(signal instanceof Error)
            // TODO: should continue and collect errors instead of returning on first failure
            return signal as Error
        
        const fs: number = mseed.meta.samplerate
        const window: number = Math.floor( HARDCODED_BIN_LENGTH_SECONDS * fs )
        
        const ratios_promise: Promise<Float32Array|Error> = (
            await workerpool.compute_band_power_ratio(
                signal, 
                fs, 
                window, 
                {min:f0_min, max:f0_max}, 
                {min:f1_min, max:f1_max})
        ).promise
        const heatmapitems_promise: Promise<HeatmapDataItemWithFile[]> = 
            convert_band_power_ratios_to_heatmap_items(
                ratios_promise, 
                base_items,
                index, 
                mseed, 
            )
        promises.push({index, promise:heatmapitems_promise})
    }

    const all_items: HeatmapDataItemWithFile[] = []
    for(const {promise} of promises) {
        const items: HeatmapDataItemWithFile[] = await promise;
        
        all_items.push(...items)
    }
    return {
        items:   all_items,
        band0_f: [f0_min, f0_max],
        band1_f: [f1_min, f1_max],
    }
}



/** Helper function to finalize creation of a heatmap, with the envelopes
 *  created by a worker pool */
async function convert_envelope_to_heatmap_items(
    envelope:   Float32Array|Promise<Float32Array|Error>, 
    meta:       MSeedMetadata, 
    mseedindex: number,
    og_items:   HeatmapDataItemWithFile[],
): Promise<EnvelopeHeatmapItem[]> {
    const maybe_envelope: Float32Array|Error = await envelope;
    if(maybe_envelope instanceof Error) {
        console.error('Error computing envelope in pool.', maybe_envelope)
        return []
    }
    envelope = maybe_envelope;

    const fs: number = meta.samplerate

    let file_max: number = 0
    const items: EnvelopeHeatmapItem[] = []
    for(const og_item of og_items) {
        if(og_item.mseedindex != mseedindex)
            continue;

        const t0: number = meta.starttime.getTime() / 1000
        const envelope_slice: Float32Array|null = slice_signal_at_time(
            envelope, 
            fs, 
            og_item.timestamp - t0, 
            HARDCODED_BIN_LENGTH_SECONDS
        )
        if(envelope_slice == null)
            continue;

        const slice_max: number = maximum(envelope_slice)
        file_max = Math.max(file_max, slice_max)

        items.push({
            ...og_item,
            color: slice_max,
        })
    }
    return items
}


async function convert_band_power_ratios_to_heatmap_items(
    ratios:     Float32Array|Promise<Float32Array|Error>,
    og_items:   HeatmapDataItemWithFile[],
    file_index: number,
    mseed:      MSEED_FileAndMeta,
): Promise<HeatmapDataItemWithFile[]> {
    const maybe_ratios: Float32Array|Error = await ratios
    if(maybe_ratios instanceof Error) {
        console.error('Error computing band power ratios in pool.', maybe_ratios)
        return []
    }
    ratios = maybe_ratios
    
    const ratio_items: HeatmapDataItemWithFile[] = []
    for(const og_item of og_items) {
        if(og_item.mseedindex != file_index)
            continue

        const t0: number = Math.round(mseed.meta.starttime.getTime() / 1000)
        const ratio: Float32Array|null = slice_signal_at_time(
            ratios, 
            1/HARDCODED_BIN_LENGTH_SECONDS, 
            og_item.timestamp - t0, 
            HARDCODED_BIN_LENGTH_SECONDS
        )
        if(ratio == null) {
            console.error(`Could not find the correct band ratio at time ${new Date(og_item.timestamp * 1000).toISOString()}`)
            continue
        }
        if(ratio.length != 1)
            console.warn(`Unexpected number of band ratios (${ratio.length}) at time ${new Date(og_item.timestamp * 1000).toISOString()}`)

        ratio_items.push({
            ...og_item,
            color: ratio[0] ?? 0
        })
    }
    return ratio_items
}



export type HeatmapColorMode =
    'station_colors'
    | 'envelope'
    | 'band_power_ratio'

export class MSEED_HeatmapSettings {
    /** Select which value drives the heatmap color. */
    $heatmap_color_mode: SignalWithDraftValue<HeatmapColorMode> =
        new SignalWithDraftValue<HeatmapColorMode>('station_colors')

    /** Lower end of the bandpass filter to apply before envelope computation */
    $envelope_bandpass_fmin: Signal<number> = new Signal<number>(0.0);

    /** Upper end of the bandpass filter to apply before envelope computation */
    $envelope_bandpass_fmax: Signal<number> = new Signal<number>(99999);

    /** Lower end of band power ratio band 1 */
    $band_power_ratio_band0_fmin: Signal<number> = new Signal<number>(0.0);

    /** Upper end of band power ratio band 1 */
    $band_power_ratio_band0_fmax: Signal<number> = new Signal<number>(99999);

    /** Lower end of band power ratio band 2 */
    $band_power_ratio_band1_fmin: Signal<number> = new Signal<number>(0.0);

    /** Upper end of band power ratio band 2 */
    $band_power_ratio_band1_fmax: Signal<number> = new Signal<number>(99999);


    to_component_settings_entries(): SettingsEntry[] {
        return [
            {
                type:    'enum',
                label:   'Heatmap color mode',
                options: [
                    {label: 'Station colors', value: 'station_colors'},
                    {label: 'Envelope', value: 'envelope'},
                    {label: 'Band Power Ratio', value: 'band_power_ratio'},
                ],
                $signal: this.$heatmap_color_mode,
            },
            {
                type:    'number',  
                label:   'Envelope bandpass lower bound (Hz)', 
                step:    1, 
                $signal: this.$envelope_bandpass_fmin,
                $show_if: signals.computed( 
                    () => this.$heatmap_color_mode.$draft.value == 'envelope' 
                )
            },
            {
                type:    'number',  
                label:   'Envelope bandpass upper bound (Hz)', 
                step:    1, 
                $signal: this.$envelope_bandpass_fmax,
                $show_if: signals.computed( 
                    () => this.$heatmap_color_mode.$draft.value == 'envelope' 
                )
            },
            {
                type:    'number',  
                label:   'Numerator band lower bound (Hz)', 
                step:    1, 
                $signal: this.$band_power_ratio_band0_fmin,
                $show_if: signals.computed( 
                    () => this.$heatmap_color_mode.$draft.value == 'band_power_ratio' 
                )
            },
            {
                type:    'number',  
                label:   'Numerator band upper bound (Hz)', 
                step:    1, 
                $signal: this.$band_power_ratio_band0_fmax,
                $show_if: signals.computed( 
                    () => this.$heatmap_color_mode.$draft.value == 'band_power_ratio' 
                )
            },
            {
                type:    'number',  
                label:   'Denominator lower bound (Hz)', 
                step:    1, 
                $signal: this.$band_power_ratio_band1_fmin,
                $show_if: signals.computed( 
                    () => this.$heatmap_color_mode.$draft.value == 'band_power_ratio' 
                )
            },
            {
                type:    'number',  
                label:   'Denominator upper bound (Hz)', 
                step:    1, 
                $signal: this.$band_power_ratio_band1_fmax,
                $show_if: signals.computed( 
                    () => this.$heatmap_color_mode.$draft.value == 'band_power_ratio' 
                )
            },
        ]
    }
}
